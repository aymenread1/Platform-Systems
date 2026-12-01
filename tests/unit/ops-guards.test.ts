// T-26 / NFR-08, FR-22 (critical): the pure guards of the owner jobs — the restore target
// decision table, the restored-database comparison, the audit retention bound (BVA 11/12/13) and
// the connection environment handed to pg tools.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BackupManifest } from '@beh/shared';
import type { TransactionSql } from 'postgres';
import { OpsError } from '../../apps/server/src/ops/backup-crypto.ts';
import { compareManifests, tableCounts } from '../../apps/server/src/ops/ops-db.ts';
import { pgEnv, pgTool } from '../../apps/server/src/ops/pg-tools.ts';
import { restoreGuard } from '../../apps/server/src/ops/restore.ts';
import { parseAuditMonths } from '../../apps/server/src/ops/retention.ts';

// Decision table: target kind × confirm × empty × wipe → refused (reason) or allowed (null).
const GUARD: Array<[string, string, string | undefined, boolean, boolean, RegExp | null]> = [
  // target, source, confirm, empty, wipe, expected
  ['beh_restore', 'beh_prod', undefined, true, false, null],
  ['beh_test', 'beh_dev', undefined, true, false, null],
  ['beh_test', 'beh_dev', undefined, false, true, null],
  ['beh_test', 'beh_dev', undefined, false, false, /not empty: pass --wipe/],
  ['beh_prod2', 'beh_prod', undefined, true, false, /not a scratch database/],
  ['beh_prod2', 'beh_prod', 'beh_prod', true, false, /not a scratch database/],
  ['beh_prod2', 'beh_prod', 'beh_prod2', true, false, null],
  ['beh_prod2', 'beh_prod', 'beh_prod2', false, true, /refusing to wipe beh_prod2/],
  ['beh_prod2', 'beh_prod', 'beh_prod2', false, false, /not empty/],
  ['beh_prod', 'beh_prod', undefined, true, false, /is the backup's source/],
  ['beh_test', 'beh_test', undefined, false, true, /is the backup's source/],
  ['beh_test', 'beh_test', 'beh_test', false, true, null],
  ['beh_testx', 'beh_dev', undefined, true, false, /not a scratch database/],
  ['test', 'beh_dev', undefined, true, false, /not a scratch database/],
];
for (const [target, source, confirm, empty, wipe, expected] of GUARD) {
  test(`NFR-08: restore guard — ${target} ← ${source}, confirm=${confirm ?? '-'}, empty=${empty}, wipe=${wipe}`, () => {
    const out = restoreGuard({ target, source, confirm, empty, wipe });
    if (expected === null) assert.equal(out, null);
    else assert.match(String(out), expected);
  });
}

const M: BackupManifest = {
  format: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  database: 'beh_dev',
  pgDump: 'pg_dump 16',
  tables: { audit_log: 5, users: 3, schema_migrations: 2 },
  forcedRls: ['audit_log', 'users'],
  migrations: ['000_a.sql', '001_b.sql'],
};
const ROLE = { exists: true, bypassRls: false, superuser: false };
const FILES = ['000_a.sql', '001_b.sql'];

test('NFR-08: integrity — an identical restore has no problems; newer migration files are not one', () => {
  assert.deepEqual(compareManifests(M, structuredClone(M), ROLE, FILES), []);
  assert.deepEqual(compareManifests(M, structuredClone(M), ROLE, [...FILES, '002_c.sql']), []);
});

test('NFR-08: integrity — every kind of mismatch is reported', () => {
  const cases: Array<[string, Partial<BackupManifest>, typeof ROLE, string[], RegExp]> = [
    [
      'count',
      { tables: { ...M.tables, users: 2 } },
      ROLE,
      FILES,
      /row count users: expected 3, found 2/,
    ],
    [
      'missing',
      { tables: { audit_log: 5, schema_migrations: 2 } },
      ROLE,
      FILES,
      /table missing: users/,
    ],
    ['extra', { tables: { ...M.tables, rogue: 0 } }, ROLE, FILES, /unexpected table: rogue/],
    ['rls', { forcedRls: ['users'] }, ROLE, FILES, /RLS not forced: audit_log/],
    ['migs', { migrations: ['000_a.sql'] }, ROLE, FILES, /migrations differ/],
    ['gap', {}, ROLE, ['000_a.sql', '000_z.sql', '001_b.sql'], /migration missing: 000_z.sql/],
    ['bypass', {}, { ...ROLE, bypassRls: true }, FILES, /can bypass RLS/],
    ['super', {}, { ...ROLE, superuser: true }, FILES, /can bypass RLS/],
    ['role', {}, { ...ROLE, exists: false }, FILES, /beh_app is missing/],
  ];
  for (const [name, change, role, files, re] of cases) {
    const problems = compareManifests(M, { ...structuredClone(M), ...change }, role, files);
    assert.ok(
      problems.some((p) => re.test(p)),
      `${name}: ${problems.join('; ')}`,
    );
  }
});

test('NFR-08: integrity — a backup with no recorded migrations compares sound', () => {
  const empty: BackupManifest = { ...M, migrations: [] };
  assert.deepEqual(compareManifests(empty, structuredClone(empty), ROLE, FILES), []);
});

test('NFR-08: table counts — an unexpected table name is refused before it reaches SQL', async () => {
  const tx = (async () => [{ relname: 'users; drop table users' }]) as unknown as TransactionSql;
  await assert.rejects(
    tableCounts(tx),
    (e: unknown) => e instanceof OpsError && /unexpected table name/.test(e.message),
  );
});

test('FR-22: audit retention — BVA 11 refused, 12/13/120 kept, 121 refused, default 12', () => {
  const refused = (v: number | string) =>
    assert.throws(
      () => parseAuditMonths(v),
      (e: unknown) => e instanceof OpsError,
      String(v),
    );
  refused(11);
  assert.equal(parseAuditMonths(12), 12);
  assert.equal(parseAuditMonths(13), 13);
  assert.equal(parseAuditMonths('13'), 13);
  assert.equal(parseAuditMonths(120), 120);
  refused(121);
  refused(0);
  refused(-12);
  refused('12.5');
  refused('abc');
  assert.equal(parseAuditMonths(undefined), 12);
  assert.equal(parseAuditMonths(''), 12);
});

test('NFR-08: pg tools get the connection through PG* variables, decoded, never argv', () => {
  const env = pgEnv(
    'postgres://beh%5Fowner:p%40ss%3Aw@db.internal:6543/beh_dev?sslmode=verify-full',
    '-c app.ops=on',
  );
  assert.deepEqual(env, {
    PGHOST: 'db.internal',
    PGPORT: '6543',
    PGUSER: 'beh_owner',
    PGPASSWORD: 'p@ss:w',
    PGDATABASE: 'beh_dev',
    PGSSLMODE: 'verify-full',
    PGOPTIONS: '-c app.ops=on',
  });
  assert.equal(pgEnv('postgresql://u:p@h/d').PGPORT, '5432');
  assert.equal(pgEnv('postgresql://u:p@h/d').PGSSLMODE, undefined);
  assert.throws(() => pgEnv('not a url'), /valid URL/);
  assert.throws(() => pgEnv('mysql://u:p@h/d'), /postgres/);
  assert.equal(pgTool('pg_dump'), 'pg_dump');
  assert.match(pgTool('pg_restore', '/opt/pg/bin'), /pg[\\/]bin[\\/]pg_restore$/);
});
