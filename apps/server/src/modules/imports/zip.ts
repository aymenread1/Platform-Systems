import { inflateRawSync } from 'node:zlib';
import { FileError } from './file-error.ts';

// FR-07 / NFR-03 zip guard for XLSX uploads (stdlib only). Nothing the zip declares is trusted:
// every entry is really inflated here, with zlib's maxOutputLength set to what is left of a
// 20 MiB budget, so a deflate bomb stops after at most that much output, whatever sizes the
// directory claims. Then the file must be exactly what the directory says:
// - no ZIP64 (a 0xFFFF / 0xFFFFFFFF marker, a ZIP64 extra field or end locator): an XLSX under
//   5 MiB never needs it, and its sizes would bypass the checks below;
// - entries back to back from byte 0 to the directory, local and central names equal, declared
//   sizes equal to the real ones; so no hidden entry and no understated size can reach ExcelJS;
// - only stored (0) or deflate (8) entries, at most 1,000 of them.
// O(file + unpacked) time, at most 20 MiB of output memory.

export const MAX_UNPACKED = 20 * 1024 * 1024;
export const MAX_ENTRIES = 1000;

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const DESCRIPTOR = 0x08074b50;
const U16 = 0xffff;
const U32 = 0xffffffff;

export interface ZipFile {
  name: string;
  data: Buffer;
}

interface Central {
  name: string;
  method: number;
  flags: number;
  packed: number;
  size: number;
  offset: number;
}

const bad = (): never => {
  throw new FileError('malformed');
};

function endRecord(buf: Buffer): number {
  const min = Math.max(0, buf.length - 22 - U16);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      if (i >= 20 && buf.readUInt32LE(i - 20) === ZIP64_LOCATOR) bad();
      return i;
    }
  }
  return bad();
}

/** True when an extra field block holds a ZIP64 record (header id 0x0001). O(extra). */
function hasZip64Extra(buf: Buffer, start: number, end: number): boolean {
  for (let p = start; p + 4 <= end; p += 4 + buf.readUInt16LE(p + 2)) {
    if (buf.readUInt16LE(p) === 0x0001) return true;
  }
  return false;
}

/** The central directory, in file order of the entries. O(entries log entries). */
function directory(buf: Buffer): { entries: Central[]; start: number } {
  const end = endRecord(buf);
  const count = buf.readUInt16LE(end + 10);
  const start = buf.readUInt32LE(end + 16);
  if (count === U16 || start === U32 || count > MAX_ENTRIES) bad();
  const entries: Central[] = [];
  let p = start;
  for (let k = 0; k < count; k++) {
    if (p + 46 > end || buf.readUInt32LE(p) !== CENTRAL) bad();
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const e: Central = {
      name: buf.toString('utf8', p + 46, p + 46 + nameLen),
      flags: buf.readUInt16LE(p + 8),
      method: buf.readUInt16LE(p + 10),
      packed: buf.readUInt32LE(p + 20),
      size: buf.readUInt32LE(p + 24),
      offset: buf.readUInt32LE(p + 42),
    };
    if (e.packed === U32 || e.size === U32 || e.offset === U32) bad();
    if (hasZip64Extra(buf, p + 46 + nameLen, p + 46 + nameLen + extraLen)) bad();
    entries.push(e);
    p += 46 + nameLen + extraLen + buf.readUInt16LE(p + 32);
  }
  return { entries: entries.sort((a, b) => a.offset - b.offset), start };
}

/** Inflates (or copies) one entry's data within `budget`; returns it and the bytes it used. */
function content(buf: Buffer, e: Central, at: number, budget: number, limit: number) {
  if (e.method === 0) {
    if (e.flags & 8 || at + e.packed > limit) bad();
    return { data: buf.subarray(at, at + e.packed), used: e.packed };
  }
  if (e.method !== 8) bad();
  try {
    const out = inflateRawSync(buf.subarray(at, limit), {
      maxOutputLength: Math.max(1, budget),
      info: true,
    }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    return { data: out.buffer, used: out.engine.bytesWritten };
  } catch {
    // Output over budget (ERR_BUFFER_TOO_LARGE) or a corrupt stream: the file is refused.
    return bad();
  }
}

/** Every entry, really unpacked and checked (see above); throws FileError('malformed'). */
export function unzip(buf: Buffer): ZipFile[] {
  const { entries, start } = directory(buf);
  const files: ZipFile[] = [];
  let next = 0;
  let budget = MAX_UNPACKED;
  for (const e of entries) {
    if (e.offset !== next || e.offset + 30 > start || buf.readUInt32LE(e.offset) !== LOCAL) bad();
    const nameLen = buf.readUInt16LE(e.offset + 26);
    const extraLen = buf.readUInt16LE(e.offset + 28);
    if (buf.toString('utf8', e.offset + 30, e.offset + 30 + nameLen) !== e.name) bad();
    if (hasZip64Extra(buf, e.offset + 30 + nameLen, e.offset + 30 + nameLen + extraLen)) bad();
    const at = e.offset + 30 + nameLen + extraLen;
    const { data, used } = content(buf, e, at, budget, start);
    if (data.length !== e.size || used !== e.packed || data.length > budget) bad();
    budget -= data.length;
    next = at + used;
    if (e.flags & 8) next += next + 4 <= start && buf.readUInt32LE(next) === DESCRIPTOR ? 16 : 12;
    files.push({ name: e.name, data });
  }
  if (next !== start) bad();
  return files;
}
