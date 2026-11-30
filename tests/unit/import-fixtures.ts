// T-15 / FR-07 test fixtures: workbooks written with ExcelJS, and hand-built zips (stored or
// deflated, with chosen declared sizes and extra fields) for files ExcelJS cannot write: macro-
// enabled workbooks, zips without a workbook part, deflate bombs that understate their size, ZIP64.
import { crc32, deflateRawSync } from 'node:zlib';
import { IMPORT_COLUMNS } from '@beh/shared';
import ExcelJS from 'exceljs';

/** A workbook whose first sheet has `rows` (the first row is usually the header); `second`
 * fills a second sheet, which import must ignore. */
export async function workbook(rows: ExcelJS.CellValue[][], second: ExcelJS.CellValue[][] = []) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('users');
  for (const r of rows) ws.addRow(r);
  if (second.length > 0) {
    const other = wb.addWorksheet('other');
    for (const r of second) other.addRow(r);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export const HEADER: ExcelJS.CellValue[] = [...IMPORT_COLUMNS];

export interface EntryOptions {
  /** Deflate the data (default: stored). */
  deflate?: boolean;
  /** Unpacked size written in both headers instead of the real one (an understated bomb). */
  declared?: number;
  /** Extra field bytes written in both headers (e.g. a ZIP64 record). */
  extra?: Buffer;
  /** Sizes after the data in a data descriptor (flag bit 3), with or without its signature. */
  descriptor?: 'signed' | 'bare';
}
export type Entry = [string, string | Buffer, EntryOptions?];

function headers(name: Buffer, data: Buffer, packed: Buffer, o: EntryOptions, offset: number) {
  const extra = o.extra ?? Buffer.alloc(0);
  const crc = crc32(data);
  const size = o.declared ?? data.length;
  const method = o.deflate ? 8 : 0;
  const flags = o.descriptor ? 8 : 0;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(flags, 6);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(size, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(extra.length, 28);
  const dir = Buffer.alloc(46);
  dir.writeUInt32LE(0x02014b50, 0);
  dir.writeUInt16LE(20, 4);
  dir.writeUInt16LE(20, 6);
  dir.writeUInt16LE(flags, 8);
  dir.writeUInt16LE(method, 10);
  dir.writeUInt32LE(crc, 16);
  dir.writeUInt32LE(packed.length, 20);
  dir.writeUInt32LE(size, 24);
  dir.writeUInt16LE(name.length, 28);
  dir.writeUInt16LE(extra.length, 30);
  dir.writeUInt32LE(offset, 42);
  const desc = Buffer.alloc(o.descriptor === 'signed' ? 16 : o.descriptor ? 12 : 0);
  if (o.descriptor) {
    const at = o.descriptor === 'signed' ? 4 : 0;
    if (at) desc.writeUInt32LE(0x08074b50, 0);
    desc.writeUInt32LE(crc, at);
    desc.writeUInt32LE(packed.length, at + 4);
    desc.writeUInt32LE(size, at + 8);
  }
  return {
    local: Buffer.concat([local, name, extra, packed, desc]),
    dir: Buffer.concat([dir, name, extra]),
  };
}

/** A zip of `entries` (stored or deflated), sizes and extras as each entry's options say. */
export function zip(entries: Entry[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text, o = {}] of entries) {
    const data = Buffer.from(text);
    const packed = o.deflate ? deflateRawSync(data) : data;
    const h = headers(Buffer.from(name), data, packed, o, offset);
    locals.push(h.local);
    central.push(h.dir);
    offset += h.local.length;
  }
  const dirBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dirBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dirBuf, end]);
}
