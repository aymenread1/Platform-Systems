// T-26 (NFR-08/NFR-09): the encrypted backup format, AES-256-GCM from node:crypto.
//
//   MAGIC (8) | manifest length (u32 BE) | manifest JSON | IV (12) | ciphertext | tag (16)
//
// Everything before the ciphertext is the GCM additional data, so the manifest (row counts the
// restore checks against) cannot be changed without the key either. A fresh random IV per file;
// one key encrypts at most a few thousand files over its life, far below the 2^32 random-IV bound.
import {
  type CipherGCM,
  createCipheriv,
  createDecipheriv,
  type DecipherGCM,
  randomBytes,
} from 'node:crypto';
import { type BackupManifest, backupManifestSchema } from '@beh/shared';

export const MAGIC = Buffer.from('BEHBAK01', 'ascii');
export const IV_BYTES = 12;
export const TAG_BYTES = 16;
export const PREFIX_BYTES = MAGIC.length + 4;
export const MAX_MANIFEST_BYTES = 1 << 20;
const ALGORITHM = 'aes-256-gcm';

/**
 * Any refusal of the backup tooling. The message never contains key material; a pg_dump /
 * pg_restore failure is reduced to its exit code and first error line with values stripped
 * (pg-tools.ts redactToolError), so no row data from DETAIL / CONTEXT / COPY lines reaches it.
 */
export class OpsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpsError';
  }
}

/** BACKUP_KEY: exactly 32 bytes, base64 (standard or URL alphabet). */
export function parseBackupKey(value: string | undefined): Buffer {
  if (!value) throw new OpsError('BACKUP_KEY is required');
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) throw new OpsError('BACKUP_KEY is not base64');
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32) throw new OpsError('BACKUP_KEY must decode to exactly 32 bytes');
  if (key.every((b) => b === key[0])) {
    throw new OpsError('BACKUP_KEY is one repeated byte (e.g. all zeros): generate a random key');
  }
  return key;
}

export function encodeHeader(manifest: BackupManifest, iv: Buffer): Buffer {
  const json = Buffer.from(JSON.stringify(backupManifestSchema.parse(manifest)), 'utf8');
  if (json.length > MAX_MANIFEST_BYTES) throw new OpsError('manifest too large');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(json.length);
  return Buffer.concat([MAGIC, len, json, iv]);
}

/** Length of the whole header from its first PREFIX_BYTES bytes. */
export function headerLength(prefix: Buffer): number {
  if (prefix.length < PREFIX_BYTES || !prefix.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new OpsError('not a backup file (bad magic)');
  }
  const len = prefix.readUInt32BE(MAGIC.length);
  if (len === 0 || len > MAX_MANIFEST_BYTES) throw new OpsError('bad manifest length');
  return PREFIX_BYTES + len + IV_BYTES;
}

export interface Header {
  manifest: BackupManifest;
  iv: Buffer;
  bytes: Buffer;
}

/** Parses a complete header. The manifest is only trusted once the tag has been verified. */
export function decodeHeader(bytes: Buffer): Header {
  const total = headerLength(bytes);
  if (bytes.length !== total) throw new OpsError('truncated header');
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.subarray(PREFIX_BYTES, total - IV_BYTES).toString('utf8'));
  } catch {
    throw new OpsError('manifest is not JSON');
  }
  const manifest = backupManifestSchema.safeParse(parsed);
  if (!manifest.success) throw new OpsError('manifest does not match the backup format');
  return { manifest: manifest.data, iv: bytes.subarray(total - IV_BYTES), bytes };
}

export function newCipher(
  key: Buffer,
  manifest: BackupManifest,
): { header: Buffer; cipher: CipherGCM } {
  const header = encodeHeader(manifest, randomBytes(IV_BYTES));
  const cipher = createCipheriv(ALGORITHM, key, header.subarray(header.length - IV_BYTES));
  cipher.setAAD(header);
  return { header, cipher };
}

export function newDecipher(key: Buffer, header: Header, tag: Buffer): DecipherGCM {
  if (tag.length !== TAG_BYTES) throw new OpsError('truncated file (no tag)');
  const decipher = createDecipheriv(ALGORITHM, key, header.iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(header.bytes);
  decipher.setAuthTag(tag);
  return decipher;
}

/** In-memory form of the file (tests and small payloads). */
export function seal(key: Buffer, manifest: BackupManifest, plain: Buffer): Buffer {
  const { header, cipher } = newCipher(key, manifest);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([header, body, cipher.getAuthTag()]);
}

/** Opens an in-memory file; throws OpsError on any change to any byte or a wrong key. */
export function open(key: Buffer, file: Buffer): { manifest: BackupManifest; plain: Buffer } {
  const total = headerLength(file.subarray(0, PREFIX_BYTES));
  if (file.length < total + TAG_BYTES) throw new OpsError('truncated file');
  const header = decodeHeader(file.subarray(0, total));
  const decipher = newDecipher(key, header, file.subarray(file.length - TAG_BYTES));
  try {
    const plain = Buffer.concat([
      decipher.update(file.subarray(total, file.length - TAG_BYTES)),
      decipher.final(),
    ]);
    return { manifest: header.manifest, plain };
  } catch {
    throw new OpsError('authentication failed: wrong key or the file was changed');
  }
}
