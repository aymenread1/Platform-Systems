// T-25 (NFR-01, TEST-ONLY tooling): the load seed only writes to a local *_test database (or one
// confirmed by name, and a remote host only with LOAD_ALLOW_REMOTE=1), and the server started for
// k6 never receives the owner (migration) credentials.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertLoadTarget, serverEnv } from '../load/guards.ts';

test('NFR-01: load seed target — decision table of host × database name × confirmations', () => {
  const url = (host: string) => `postgres://o:p@${host}:5432/x`;
  const cases: Array<[string, string, Record<string, string>, boolean]> = [
    [url('localhost'), 'beh_test', {}, true],
    [url('127.0.0.1'), 'beh_test', {}, true],
    [url('[::1]'), 'beh_test', {}, true],
    [url('localhost'), 'beh_dev', {}, false],
    [url('localhost'), 'beh_dev', { LOAD_DB_CONFIRM: 'beh_dev' }, true],
    [url('db.example.sa'), 'beh_test', {}, false],
    [url('db.example.sa'), 'beh_test', { LOAD_ALLOW_REMOTE: '1' }, true],
    [url('db.example.sa'), 'stage', { LOAD_ALLOW_REMOTE: '1' }, false],
    [url('db.example.sa'), 'stage', { LOAD_ALLOW_REMOTE: '1', LOAD_DB_CONFIRM: 'stage' }, true],
    [url('127.0.0.2'), 'beh_test', { LOAD_ALLOW_REMOTE: 'yes' }, false],
    ['not a url', 'beh_test', {}, false],
  ];
  for (const [u, name, env, ok] of cases) {
    const run = () => assertLoadTarget(u, name, env);
    if (ok) assert.doesNotThrow(run, `${u} ${name} ${JSON.stringify(env)}`);
    else assert.throws(run, /refusing/, `${u} ${name} ${JSON.stringify(env)}`);
  }
});

test('NFR-01: the k6 server env drops every *_MIGRATION_* variable and keeps the rest', () => {
  const env = serverEnv(
    {
      TEST_MIGRATION_DATABASE_URL: 'owner',
      LOAD_MIGRATION_DATABASE_URL: 'owner',
      MIGRATION_DATABASE_URL: 'owner',
      PATH: '/bin',
      TEST_DATABASE_URL: 'app',
    },
    { PORT: '3102' },
  );
  assert.deepEqual(env, { PATH: '/bin', TEST_DATABASE_URL: 'app', PORT: '3102' });
});
