// T-26 (NFR-08): streaming read and write of the encrypted backup file. Plaintext never touches
// the disk: the dump is encrypted as it streams in, and on restore it is decrypted as it streams
// into pg_restore, after a first full pass has verified the tag.
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, open as openFile, rename, rm } from 'node:fs/promises';
import { PassThrough, Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { BackupManifest } from '@beh/shared';
import {
  decodeHeader,
  type Header,
  headerLength,
  newCipher,
  newDecipher,
  OpsError,
  PREFIX_BYTES,
  TAG_BYTES,
} from './backup-crypto.ts';

export interface FileInfo {
  header: Header;
  bodyStart: number;
  bodyEnd: number; // exclusive
  tag: Buffer;
}

async function readAt(path: string, start: number, length: number): Promise<Buffer> {
  const fh = await openFile(path, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** Header, body range and tag of a backup file (nothing is trusted until verifyFile passes). */
export async function inspectFile(path: string): Promise<FileInfo> {
  const fh = await openFile(path, 'r');
  const { size } = await fh.stat();
  await fh.close();
  const total = headerLength(await readAt(path, 0, PREFIX_BYTES));
  if (size < total + TAG_BYTES) throw new OpsError('truncated file');
  const header = decodeHeader(await readAt(path, 0, total));
  return {
    header,
    bodyStart: total,
    bodyEnd: size - TAG_BYTES,
    tag: await readAt(path, size - TAG_BYTES, TAG_BYTES),
  };
}

/** The plaintext as a stream; it errors (OpsError) at the end when the tag does not match. */
export function decryptStream(path: string, key: Buffer, info: FileInfo): Readable {
  const decipher = newDecipher(key, info.header, info.tag);
  const out = new PassThrough();
  const body: Readable =
    info.bodyEnd > info.bodyStart
      ? createReadStream(path, { start: info.bodyStart, end: info.bodyEnd - 1 })
      : Readable.from([]);
  body.on('error', (err) => out.destroy(err));
  decipher.on('error', () =>
    out.destroy(new OpsError('authentication failed: wrong key or the file was changed')),
  );
  body.pipe(decipher).pipe(out);
  return out;
}

/** Full authentication pass (O(file size), constant memory). Returns the trusted manifest. */
export async function verifyFile(
  path: string,
  key: Buffer,
): Promise<{ info: FileInfo; manifest: BackupManifest }> {
  const info = await inspectFile(path);
  const sink = new Writable({ write: (_chunk, _enc, done) => done() });
  await pipeline(decryptStream(path, key, info), sink);
  return { info, manifest: info.header.manifest };
}

/**
 * Encrypts `source` into `outPath` (owner-only mode 0600). Written to `<outPath>.partial` and
 * renamed only when the stream and its `producer` (the pg_dump process) both succeeded, so a
 * failed backup never leaves a file that looks finished.
 */
export async function writeEncrypted(
  source: Readable,
  outPath: string,
  key: Buffer,
  manifest: BackupManifest,
  producer: Promise<void> = Promise.resolve(),
): Promise<number> {
  const partial = `${outPath}.partial`;
  const { header, cipher } = newCipher(key, manifest);
  try {
    const out = createWriteStream(partial, { mode: 0o600, flags: 'wx' });
    out.write(header);
    const settled = await Promise.allSettled([pipeline(source, cipher, out), producer]);
    for (const s of settled) if (s.status === 'rejected') throw s.reason;
    const bytes = out.bytesWritten;
    await appendFile(partial, cipher.getAuthTag());
    await rename(partial, outPath);
    return bytes + TAG_BYTES;
  } catch (err) {
    await rm(partial, { force: true });
    throw err;
  }
}
