import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { buildApp } from '../../apps/server/src/app.ts';
import { migrate } from '../../apps/server/src/db/migrate.ts';

const appUrl = process.env.TEST_DATABASE_URL ?? '';
const ownerUrl = process.env.TEST_MIGRATION_DATABASE_URL ?? '';
const sql = postgres(appUrl);
const owner = postgres(ownerUrl, { onnotice: () => undefined });

before(async () => {
  assert.ok(appUrl && ownerUrl, 'TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL are required');
  await migrate(ownerUrl);
});
after(async () => {
  await sql.end();
  await owner.end();
});

test('NFR-07 (T-00): health returns 200 against real db', async () => {
  const app = await buildApp({ sql });
  const res = await app.inject('/api/v1/health');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { status: 'ok', db: 'up' });
  await app.close();
});

test('NFR-05 (T-00): migration runner is idempotent', async () => {
  const before = await owner`select name, applied_at from schema_migrations order by name`;
  const second = await migrate(ownerUrl);
  const third = await migrate(ownerUrl);
  const after = await owner`select name, applied_at from schema_migrations order by name`;
  assert.deepEqual(second, []);
  assert.deepEqual(third, []);
  assert.deepEqual(after, before);
  assert.ok(after.some((r) => r.name === '000_schema_migrations.sql'));
});

test('FR-03 (T-00): runtime role can use schema public and is not BYPASSRLS', async () => {
  const [role] = await owner`select rolbypassrls from pg_roles where rolname = 'beh_app'`;
  assert.equal(role?.rolbypassrls, false);
  const [priv] = await owner`select has_schema_privilege('beh_app', 'public', 'USAGE') as ok`;
  assert.equal(priv?.ok, true);
});

async function withMigrationsDir(
  files: Record<string, string>,
  run: (dir: string) => Promise<void>,
) {
  const dir = await mkdtemp(path.join(tmpdir(), 'beh-mig-'));
  try {
    for (const [name, text] of Object.entries(files)) await writeFile(path.join(dir, name), text);
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await owner`delete from schema_migrations where name ~ '^90[0-9]_t00_'`;
    await owner`drop table if exists t00_probe`;
  }
}

test('NFR-05 (T-00): runner applies new files once, in order, and records them', async () => {
  const files = {
    '900_t00_a.sql': 'create table t00_probe (id int);',
    '901_t00_b.sql': 'insert into t00_probe values (1);',
  };
  await withMigrationsDir(files, async (dir) => {
    assert.deepEqual(await migrate(ownerUrl, dir), ['900_t00_a.sql', '901_t00_b.sql']);
    assert.deepEqual(await migrate(ownerUrl, dir), []);
    const rows = await owner`select count(*)::int as n from t00_probe`;
    assert.equal(rows[0]?.n, 1);
  });
});

test('NFR-05 (T-01): concurrent migration runners apply each file exactly once (advisory lock)', async () => {
  const files = {
    '900_t00_slow.sql': 'select pg_sleep(0.3); create table t00_probe (id int);',
    '901_t00_row.sql': 'insert into t00_probe values (1);',
  };
  await withMigrationsDir(files, async (dir) => {
    const results = await Promise.all([1, 2, 3].map(() => migrate(ownerUrl, dir)));
    assert.deepEqual(results.flat().sort(), ['900_t00_slow.sql', '901_t00_row.sql']);
    const rows = await owner`select count(*)::int as n from t00_probe`;
    assert.equal(rows[0]?.n, 1);
  });
});

const cli = fileURLToPath(new URL('../../apps/server/src/db/migrate-cli.ts', import.meta.url));
function runCli(env: Record<string, string>) {
  const { PATH, SystemRoot } = process.env;
  return new Promise<{ code: number; out: string }>((resolve) => {
    execFile(
      process.execPath,
      [cli],
      { env: { PATH, SystemRoot, ...env } },
      (err, stdout, stderr) =>
        resolve({ code: err ? Number(err.code ?? 1) : 0, out: stdout + stderr }),
    );
  });
}

test('NFR-05 (T-01): migrate CLI without MIGRATION_DATABASE_URL exits 1 with a clear message', async () => {
  const { code, out } = await runCli({});
  assert.equal(code, 1);
  assert.match(out, /MIGRATION_DATABASE_URL is required/);
});

test('NFR-05 (T-01): migrate CLI against an up-to-date database reports "up to date"', async () => {
  const { code, out } = await runCli({ MIGRATION_DATABASE_URL: ownerUrl });
  assert.equal(code, 0);
  assert.match(out, /up to date/);
});

test('NFR-05 (T-00): failing migration rolls back and is not recorded', async () => {
  const files = { '900_t00_bad.sql': 'create table t00_probe (id int); select 1/0;' };
  await withMigrationsDir(files, async (dir) => {
    await assert.rejects(migrate(ownerUrl, dir));
    const [t] = await owner`select to_regclass('public.t00_probe') as t`;
    assert.equal(t?.t, null);
    const rec = await owner`select 1 from schema_migrations where name = '900_t00_bad.sql'`;
    assert.equal(rec.length, 0);
  });
});
