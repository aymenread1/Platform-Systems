// T-26 review (NFR-08/NFR-09, FR-22): tool errors carry no row data, the restore reads only bytes
// it verified, weak keys and bracketed IPv6 hosts are handled, a failed open never leaves an
// unhandled pg_dump rejection, and a retention run with a failed step exits non-zero.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';
import type { BackupManifest } from '@beh/shared';
import { OpsError, parseBackupKey } from '../../apps/server/src/ops/backup-crypto.ts';
import {
  decryptStream,
  verifiedCopy,
  writeEncrypted,
} from '../../apps/server/src/ops/backup-file.ts';
import { pgEnv, redactToolError, runTool } from '../../apps/server/src/ops/pg-tools.ts';
import { assertRetentionOk, type RetentionReport } from '../../apps/server/src/ops/retention.ts';

const dir = mkdtempSync(path.join(tmpdir(), 'beh-hardening-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const KEY = randomBytes(32);
const M: BackupManifest = {
  format: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  database: 'beh_test',
  pgDump: 'pg_dump 16',
  tables: { users: 1 },
  forcedRls: ['users'],
  migrations: ['000_a.sql'],
};
const isOps = (re: RegExp) => (e: unknown) => e instanceof OpsError && re.test(e.message);
const PII = 'layla.x@bank-a.sa';

const STDERR = [
  `pg_restore: error: could not execute query: ERROR:  duplicate key value violates unique constraint "users_email_key"`,
  `DETAIL:  Key (email)=(${PII}) already exists.`,
  `CONTEXT:  COPY users, line 3: "5f0c	${PII}	ليلى"`,
  `Command was: COPY public.users (id, email) FROM stdin;`,
].join('\n');

test('NFR-08: tool errors — the first error line only, values stripped (no DETAIL, CONTEXT or COPY data)', () => {
  const cases: Array<[string, RegExp, RegExp]> = [
    [STDERR, /duplicate key value violates unique constraint/, /bank-a|ليلى|Key \(email\)/],
    [`ERROR:  invalid input syntax for type uuid: "${PII}"`, /invalid input syntax/, /bank-a/],
    [`ERROR:  bad value '${PII}'\nHINT: x`, /bad value/, /bank-a|HINT/],
    [`noise\nKey (email)=(${PII}) ERROR: x`, /Key \(email\)=\(…\)/, /bank-a/],
    ['boom', /^boom$/, /bank-a/],
    ['', /^$/, /./],
  ];
  for (const [input, keep, gone] of cases) {
    const out = redactToolError(input);
    assert.match(out, keep, input);
    assert.doesNotMatch(out, gone, input);
  }
  assert.ok(redactToolError(`ERROR: ${'x'.repeat(1000)}`).length <= 300);
});

test('NFR-08: a pg_restore failure surfaces its exit code and error, never the row in DETAIL', async () => {
  const script = `process.stderr.write(${JSON.stringify(STDERR)}); process.exit(1)`;
  await assert.rejects(runTool(process.execPath, ['-e', script], {}).done, (e: unknown) => {
    assert.ok(e instanceof OpsError);
    assert.match(e.message, /exited with 1: .*duplicate key value/);
    assert.ok(!e.message.includes(PII) && !e.message.includes('ليلى'), e.message);
    return true;
  });
});

test('NFR-08: restore TOCTOU — the original swapped after verification does not reach the restore', async () => {
  const plain = randomBytes(40_000);
  const original = path.join(dir, 'a.behbak');
  await writeEncrypted(Readable.from([plain]), original, KEY, M);
  const copy = await verifiedCopy(original, KEY);
  try {
    const swapped = Buffer.from(readFileSync(original));
    swapped[swapped.length - 100] = (swapped[swapped.length - 100] ?? 0) ^ 1;
    writeFileSync(original, swapped); // the attacker's swap, between the two passes
    assert.notEqual(copy.file, original);
    if (process.platform !== 'win32') assert.equal(statSync(copy.file).mode & 0o077, 0);
    const back = Buffer.concat(await decryptStream(copy.file, KEY, copy.info).toArray());
    assert.ok(back.equals(plain), 'the restore reads exactly the verified bytes');
  } finally {
    await copy.dispose();
  }
  assert.ok(!existsSync(copy.file), 'the private copy is removed');
  await assert.rejects(verifiedCopy(original, KEY), isOps(/authentication failed/));
});

test('NFR-08: a backup file that cannot even be opened leaves no unhandled pg_dump rejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const producer = new Promise<void>((_, reject) =>
      setTimeout(() => reject(new OpsError('pg_dump exited with 1')), 20),
    );
    await assert.rejects(
      writeEncrypted(
        Readable.from([Buffer.from('x')]),
        path.join(dir, 'bad\0name'),
        KEY,
        M,
        producer,
      ),
    );
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('NFR-09: BACKUP_KEY — a key of one repeated byte (all zeros, all 0xff) is refused', () => {
  for (const fill of [0x00, 0xff, 0x41]) {
    assert.throws(
      () => parseBackupKey(Buffer.alloc(32, fill).toString('base64')),
      isOps(/repeated byte/),
    );
  }
  const almost = Buffer.alloc(32, 0);
  almost[31] = 1;
  assert.equal(parseBackupKey(almost.toString('base64')).length, 32, 'one differing byte is a key');
});

test('NFR-08: pg tools — a bracketed IPv6 host reaches PGHOST without brackets', () => {
  assert.equal(pgEnv('postgres://u:p@[::1]:5433/d').PGHOST, '::1');
  assert.equal(pgEnv('postgres://u:p@[2001:db8::5]/d').PGHOST, '2001:db8::5');
  assert.equal(pgEnv('postgres://u:p@127.0.0.1/d').PGHOST, '127.0.0.1');
});

test('FR-22: a retention run with any failed step is refused (exit 1), naming the steps', () => {
  const report = { failed: [] } as unknown as RetentionReport;
  assert.doesNotThrow(() => assertRetentionOk(report));
  for (const failed of [['partitionsCreate'], ['partitionsDrop', 'banks']]) {
    assert.throws(
      () => assertRetentionOk({ ...report, failed }),
      isOps(new RegExp(`retention steps failed: ${failed.join(', ')}`)),
    );
  }
});
