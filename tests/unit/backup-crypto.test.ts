// T-26 / NFR-08, NFR-09 (critical): the encrypted backup format. Round trip for any payload and
// manifest (property), and fail-closed on every kind of damage: any flipped bit anywhere (header,
// manifest, IV, ciphertext, tag), truncation, a wrong key, a malformed key.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { type BackupManifest, backupManifestSchema } from '@beh/shared';
import fc from 'fast-check';
import {
  decodeHeader,
  encodeHeader,
  headerLength,
  IV_BYTES,
  MAGIC,
  MAX_MANIFEST_BYTES,
  newDecipher,
  OpsError,
  open,
  PREFIX_BYTES,
  parseBackupKey,
  seal,
  TAG_BYTES,
} from '../../apps/server/src/ops/backup-crypto.ts';

const MANIFEST: BackupManifest = {
  format: 1,
  createdAt: '2026-12-01T02:00:00.000Z',
  database: 'beh_dev',
  pgDump: 'pg_dump (PostgreSQL) 16.16',
  tables: { audit_log: 3, users: 2 },
  forcedRls: ['audit_log', 'users'],
  migrations: ['000_schema_migrations.sql', '001_tenancy.sql'],
};
const KEY = randomBytes(32);
const fails = (fn: () => unknown, re = /./, message?: string) =>
  assert.throws(fn, (e: unknown) => e instanceof OpsError && re.test(e.message), message);

const manifestArb = fc.record({
  format: fc.constant(1 as const),
  createdAt: fc.constant('2026-12-01T02:00:00.000Z'),
  database: fc.stringMatching(/^[a-z0-9_]{1,63}$/),
  pgDump: fc.string({ maxLength: 200 }),
  tables: fc.dictionary(fc.stringMatching(/^[a-z0-9_]{1,20}$/), fc.nat(), { maxKeys: 20 }),
  forcedRls: fc.array(fc.stringMatching(/^[a-z0-9_]{1,20}$/), { maxLength: 20 }),
  migrations: fc.array(fc.stringMatching(/^\d{3}_[a-z0-9_]{1,20}\.sql$/), { maxLength: 30 }),
});

test('NFR-08: property — open(seal(m, p)) returns m and p for any manifest and payload (0–4 KiB)', () => {
  fc.assert(
    fc.property(manifestArb, fc.uint8Array({ maxLength: 4096 }), (m, bytes) => {
      const plain = Buffer.from(bytes);
      const out = open(KEY, seal(KEY, m, plain));
      assert.deepEqual(out.manifest, backupManifestSchema.parse(m));
      assert.ok(out.plain.equals(plain));
    }),
    { numRuns: 200 },
  );
});

test('NFR-08: property — flipping any bit of any byte of the file fails closed', () => {
  const file = seal(KEY, MANIFEST, randomBytes(300));
  fc.assert(
    fc.property(fc.nat({ max: file.length - 1 }), fc.integer({ min: 0, max: 7 }), (at, bit) => {
      const bad = Buffer.from(file);
      bad[at] = (bad[at] ?? 0) ^ (1 << bit);
      fails(() => open(KEY, bad));
    }),
    { numRuns: 400 },
  );
});

test('NFR-08: every region tampered (magic, length, manifest, IV, body, tag) is refused', () => {
  const file = seal(KEY, MANIFEST, Buffer.from('dump bytes'));
  const total = headerLength(file.subarray(0, PREFIX_BYTES));
  const cases: Array<[string, number, RegExp]> = [
    ['magic', 0, /bad magic/],
    ['length', MAGIC.length + 3, /./],
    ['manifest', PREFIX_BYTES + 5, /./],
    ['iv', total - IV_BYTES, /authentication failed/],
    ['body', total, /authentication failed/],
    ['tag', file.length - 1, /authentication failed/],
  ];
  for (const [region, at, re] of cases) {
    const bad = Buffer.from(file);
    bad[at] = (bad[at] ?? 0) ^ 1;
    fails(() => open(KEY, bad), re, region);
  }
});

test('NFR-08: a manifest edited into another valid manifest (a row count) fails the tag check', () => {
  const file = seal(KEY, MANIFEST, Buffer.from('x'));
  const edited = Buffer.from(file.toString('latin1').replace('"users":2', '"users":9'), 'latin1');
  assert.notDeepEqual(edited, file);
  fails(() => open(KEY, edited), /authentication failed/);
});

test('NFR-08: wrong key, truncation and a missing tag fail closed', () => {
  const file = seal(KEY, MANIFEST, randomBytes(64));
  fails(() => open(randomBytes(32), file), /authentication failed/);
  for (const cut of [1, TAG_BYTES, TAG_BYTES + 1, 64 + TAG_BYTES]) {
    fails(() => open(KEY, file.subarray(0, file.length - cut)));
  }
  fails(() => open(KEY, file.subarray(0, PREFIX_BYTES)));
  fails(() => open(KEY, Buffer.alloc(0)), /bad magic/);
  const header = decodeHeader(file.subarray(0, headerLength(file)));
  fails(() => newDecipher(KEY, header, Buffer.alloc(TAG_BYTES - 1)), /no tag/);
});

test('NFR-08: two backups of the same data never share an IV or ciphertext', () => {
  const plain = Buffer.alloc(256, 1);
  const a = seal(KEY, MANIFEST, plain);
  const b = seal(KEY, MANIFEST, plain);
  assert.notDeepEqual(a.subarray(-TAG_BYTES - 256), b.subarray(-TAG_BYTES - 256));
});

test('NFR-09: BACKUP_KEY — BVA on length (31/32/33 bytes), empty, non-base64, base64url', () => {
  const b64 = (n: number) => randomBytes(n).toString('base64');
  fails(() => parseBackupKey(undefined), /required/);
  fails(() => parseBackupKey(''), /required/);
  fails(() => parseBackupKey(b64(31)), /32 bytes/);
  assert.equal(parseBackupKey(b64(32)).length, 32);
  fails(() => parseBackupKey(b64(33)), /32 bytes/);
  fails(() => parseBackupKey('not base64!'), /not base64/);
  assert.equal(parseBackupKey(randomBytes(32).toString('base64url')).length, 32);
});

test('NFR-08: header — length BVA (0, 1, max, max+1) and a manifest outside the format', () => {
  const prefix = (len: number) => {
    const b = Buffer.alloc(PREFIX_BYTES);
    MAGIC.copy(b);
    b.writeUInt32BE(len, MAGIC.length);
    return b;
  };
  fails(() => headerLength(prefix(0)), /length/);
  assert.equal(headerLength(prefix(1)), PREFIX_BYTES + 1 + IV_BYTES);
  assert.equal(
    headerLength(prefix(MAX_MANIFEST_BYTES)),
    PREFIX_BYTES + MAX_MANIFEST_BYTES + IV_BYTES,
  );
  fails(() => headerLength(prefix(MAX_MANIFEST_BYTES + 1)), /length/);
  const iv = Buffer.alloc(IV_BYTES);
  const withJson = (json: string) => {
    const body = Buffer.from(json);
    return Buffer.concat([prefix(body.length), body, iv]);
  };
  fails(() => decodeHeader(withJson('{not json')), /not JSON/);
  fails(() => decodeHeader(withJson('{"format":2}')), /format/);
  fails(() => decodeHeader(withJson(JSON.stringify({ ...MANIFEST, extra: 1 }))), /format/);
  fails(() => decodeHeader(encodeHeader(MANIFEST, iv).subarray(1)), /bad magic/);
  fails(
    () => decodeHeader(Buffer.concat([encodeHeader(MANIFEST, iv), Buffer.alloc(1)])),
    /truncated/,
  );
  assert.throws(() => encodeHeader({ ...MANIFEST, database: 'Bad Name' }, iv));
  const huge = { ...MANIFEST, pgDump: 'x'.repeat(200), tables: {} as Record<string, number> };
  for (let i = 0; i < 40_000; i++) huge.tables[`t${i}_${'y'.repeat(20)}`] = i;
  fails(() => encodeHeader(huge, iv), /too large/);
});
