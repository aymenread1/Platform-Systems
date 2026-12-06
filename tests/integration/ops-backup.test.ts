// T-26 / NFR-08, NFR-09 (critical): a real pg_dump → AES-256-GCM → pg_restore round trip on the
// test database, and every refusal: the app role, a forced table the job cannot read, a tampered
// file (refused before the target is touched), an unsafe target, a manifest that does not match.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import { runBackup } from '../../apps/server/src/ops/backup.ts';
import { OpsError } from '../../apps/server/src/ops/backup-crypto.ts';
import { main } from '../../apps/server/src/ops/cli.ts';
import { collectManifest, opsTx } from '../../apps/server/src/ops/ops-db.ts';
import { checkRestored, migrationFiles, runRestore } from '../../apps/server/src/ops/restore.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
const dir = mkdtempSync(path.join(tmpdir(), 'beh-ops-'));
const KEY = randomBytes(32);
// PG_BIN_DIR, else the default Windows install of the local dev setup, else PATH.
const WINDOWS_PG = 'C:/Program Files/PostgreSQL/16/bin';
const pgBinDir = process.env.PG_BIN_DIR || (existsSync(WINDOWS_PG) ? WINDOWS_PG : undefined);
const isOps = (re: RegExp) => (e: unknown) => e instanceof OpsError && re.test(e.message);
let n = 0;
const file = () => path.join(dir, `t${n++}.behbak`);
const tableCount = async () =>
  Number(
    (
      await dbs.owner`select count(*)::int as n from pg_class
                          where relnamespace = 'public'::regnamespace`
    )[0]?.n,
  );

before(async () => {
  await h.prepare(dbs);
  await h.reset(dbs);
  await h.seed(dbs);
  await h.ensureContent(dbs);
});
after(async () => {
  rmSync(dir, { recursive: true, force: true });
  await h.reset(dbs);
  await dbs.db.end();
  await dbs.owner.end();
});

test('NFR-08: backup → restore over the scratch test DB → every table, count, policy and grant is back', async () => {
  const out = file();
  const b = await runBackup({ sourceUrl: h.ownerUrl, outFile: out, key: KEY, pgBinDir });
  assert.equal(b.manifest.database, 'beh_test');
  assert.ok((b.manifest.tables.users ?? 0) >= 8 && (b.manifest.tables.content_items ?? 0) > 0);
  assert.ok(b.manifest.forcedRls.includes('audit_log') && b.manifest.forcedRls.includes('users'));
  assert.ok(
    !readFileSync(out).includes(Buffer.from('trainee@bank-a.sa')),
    'no plaintext in the file',
  );
  const policies =
    await dbs.owner`select count(*)::int as n from pg_policies where schemaname = 'public'`;
  const r = await runRestore({
    file: out,
    key: KEY,
    targetUrl: h.ownerUrl,
    wipe: true,
    confirm: 'beh_test',
    pgBinDir,
  });
  assert.equal(r.target, 'beh_test');
  assert.deepEqual(r.pending, []);
  assert.ok(r.ms.total >= r.ms.restore);
  const again =
    await dbs.owner`select count(*)::int as n from pg_policies where schemaname = 'public'`;
  assert.equal(again[0]?.n, policies[0]?.n);
  // the app role still works under RLS on the restored schema, and still sees one bank only
  const seen = await withTenant(dbs.db, h.BANK_A, (tx) => tx`select distinct tenant_id from users`);
  assert.deepEqual(
    seen.map((x) => x.tenant_id),
    [h.BANK_A],
  );
});

test('NFR-08: the app role cannot take a backup (owner jobs refuse it)', async () => {
  const out = file();
  await assert.rejects(
    runBackup({ sourceUrl: h.appUrl, outFile: out, key: KEY, pgBinDir }),
    isOps(/migration owner/),
  );
});

test('NFR-08: a forced-RLS table without ops_read stops the backup (no half-empty dump)', async () => {
  await dbs.owner`create table ops_probe (id int)`;
  await dbs.owner`alter table ops_probe enable row level security`;
  await dbs.owner`alter table ops_probe force row level security`;
  try {
    await assert.rejects(
      runBackup({ sourceUrl: h.ownerUrl, outFile: file(), key: KEY, pgBinDir }),
      isOps(/no ops_read policy on: ops_probe/),
    );
  } finally {
    await dbs.owner`drop table ops_probe`;
  }
});

test('NFR-08: a tampered backup or a wrong key is refused before the target database is touched', async () => {
  const out = file();
  await runBackup({ sourceUrl: h.ownerUrl, outFile: out, key: KEY, pgBinDir });
  const bad = Buffer.from(readFileSync(out));
  bad[bad.length - 100] = (bad[bad.length - 100] ?? 0) ^ 1;
  const tampered = file();
  writeFileSync(tampered, bad);
  const tables = await tableCount();
  for (const [f, key] of [
    [tampered, KEY],
    [out, randomBytes(32)],
  ] as const) {
    await assert.rejects(
      runRestore({
        file: f,
        key,
        targetUrl: h.ownerUrl,
        wipe: true,
        confirm: 'beh_test',
        pgBinDir,
      }),
      isOps(/authentication failed/),
    );
  }
  assert.equal(await tableCount(), tables, 'nothing was wiped');
});

test('NFR-08: unsafe targets are refused — non-empty without --wipe, the source without --confirm', async () => {
  const out = file();
  await runBackup({ sourceUrl: h.ownerUrl, outFile: out, key: KEY, pgBinDir });
  const tables = await tableCount();
  await assert.rejects(
    runRestore({ file: out, key: KEY, targetUrl: h.ownerUrl, confirm: 'beh_test', pgBinDir }),
    isOps(/not empty: pass --wipe/),
  );
  await assert.rejects(
    runRestore({ file: out, key: KEY, targetUrl: h.ownerUrl, wipe: true, pgBinDir }),
    isOps(/source database/),
  );
  assert.equal(await tableCount(), tables);
});

test('NFR-08: integrity — a manifest that does not match the database fails the check', async () => {
  const actual = await opsTx(
    dbs.owner,
    (tx) => collectManifest(tx, 'pg_dump', new Date()),
    'read only',
  );
  const files = await migrationFiles();
  assert.deepEqual(await checkRestored(dbs.owner, actual, files), []);
  const more = { ...actual, tables: { ...actual.tables, users: (actual.tables.users ?? 0) + 1 } };
  await assert.rejects(checkRestored(dbs.owner, more, files), isOps(/row count users/));
  const forced = { ...actual, forcedRls: [...actual.forcedRls, 'schema_migrations'] };
  await assert.rejects(
    checkRestored(dbs.owner, forced, files),
    isOps(/RLS not forced: schema_migrations/),
  );
});

test('NFR-08: CLI — backup, restore and a retention dry run succeed as the owner and print JSON only', async () => {
  const key = randomBytes(32).toString('base64');
  const out = file();
  const env = {
    MIGRATION_DATABASE_URL: h.ownerUrl,
    RESTORE_DATABASE_URL: h.ownerUrl,
    BACKUP_KEY: key,
    PG_BIN_DIR: pgBinDir,
  };
  const lines: string[] = [];
  const errs: string[] = [];
  const run = (cmd: 'backup' | 'restore' | 'retention', argv: string[]) =>
    main(
      cmd,
      argv,
      env,
      (l) => lines.push(l),
      (l) => errs.push(l),
    );
  assert.equal(await run('backup', ['--out', out]), 0, errs.join());
  assert.equal(
    await run('restore', ['--file', out, '--wipe', '--confirm', 'beh_test']),
    0,
    errs.join(),
  );
  assert.equal(await run('retention', ['--dry-run']), 0, errs.join());
  const [b, r, t] = lines.map((l) => JSON.parse(l));
  assert.equal(b.database, 'beh_test');
  assert.equal(r.result, 'ok');
  assert.equal(t.dryRun, true);
  assert.ok(!lines.join().includes(key) && !lines.join().includes('postgres://'));
  assert.equal(await run('backup', ['--out', out]), 1, 'an existing file is never overwritten');
  assert.match(errs.join(), /OpsError|EEXIST|exists/);
});

test('NFR-08: a restore role that does not own the target is refused before anything is dropped', async () => {
  const out = file();
  await runBackup({ sourceUrl: h.ownerUrl, outFile: out, key: KEY, pgBinDir });
  const tables = await tableCount();
  await assert.rejects(
    runRestore({
      file: out,
      key: KEY,
      targetUrl: h.appUrl,
      wipe: true,
      confirm: 'beh_test',
      pgBinDir,
    }),
    isOps(/does not own beh_test/),
  );
  assert.equal(await tableCount(), tables, 'nothing was wiped');
});

test('NFR-08: integrity — with an empty migrations table every migration file is pending', async () => {
  const saved = await dbs.owner`select name, applied_at from schema_migrations`;
  const files = await migrationFiles();
  await dbs.owner`delete from schema_migrations`;
  try {
    const actual = await opsTx(
      dbs.owner,
      (tx) => collectManifest(tx, 'pg_dump', new Date()),
      'read only',
    );
    assert.deepEqual(actual.migrations, []);
    assert.deepEqual(await checkRestored(dbs.owner, actual, files), files);
  } finally {
    for (const r of saved) {
      await dbs.owner`insert into schema_migrations (name, applied_at) values (${r.name}, ${r.applied_at})`;
    }
  }
  const [back] = await dbs.owner`select count(*)::int as n from schema_migrations`;
  assert.equal(back?.n, saved.length);
});
