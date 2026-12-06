// T-26 / NFR-08 (critical): the owner-job entry points fail closed on bad arguments or a missing
// environment, exit 1, and never echo a secret. No database is needed: every case is refused
// before (or at) the first connection, to an unreachable local port.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { type Command, main } from '../../apps/server/src/ops/cli.ts';

const KEY = randomBytes(32).toString('base64');
const DEAD = 'postgres://owner:s3cret-pw@127.0.0.1:1/beh_none';
const FULL = { MIGRATION_DATABASE_URL: DEAD, RESTORE_DATABASE_URL: DEAD, BACKUP_KEY: KEY };

async function run(cmd: Command, argv: string[], env: Record<string, string | undefined>) {
  const lines: string[] = [];
  const errs: string[] = [];
  const code = await main(
    cmd,
    argv,
    env,
    (l) => lines.push(l),
    (l) => errs.push(l),
  );
  return { code, lines, err: errs.join('\n') };
}

const cases: Array<[string, Command, string[], Record<string, string | undefined>, RegExp]> = [
  ['backup without --out', 'backup', [], FULL, /--out <file> is required/],
  ['backup with unknown flag', 'backup', ['--out', 'x', '--nope'], FULL, /nope/],
  [
    'backup without MIGRATION_DATABASE_URL',
    'backup',
    ['--out', 'x'],
    { ...FULL, MIGRATION_DATABASE_URL: undefined },
    /MIGRATION_DATABASE_URL is required/,
  ],
  [
    'backup with empty MIGRATION_DATABASE_URL',
    'backup',
    ['--out', 'x'],
    { ...FULL, MIGRATION_DATABASE_URL: '' },
    /MIGRATION_DATABASE_URL is required/,
  ],
  [
    'backup without BACKUP_KEY',
    'backup',
    ['--out', 'x'],
    { ...FULL, BACKUP_KEY: undefined },
    /BACKUP_KEY/,
  ],
  [
    'backup with a short BACKUP_KEY',
    'backup',
    ['--out', 'x'],
    { ...FULL, BACKUP_KEY: 'c2hvcnQ=' },
    /BACKUP_KEY/,
  ],
  ['restore without --file', 'restore', [], FULL, /--file <file> is required/],
  ['restore with unknown flag', 'restore', ['--file', 'x', '--force'], FULL, /force/],
  [
    'restore without RESTORE_DATABASE_URL',
    'restore',
    ['--file', 'x'],
    { ...FULL, RESTORE_DATABASE_URL: undefined },
    /RESTORE_DATABASE_URL is required/,
  ],
  [
    'restore without BACKUP_KEY',
    'restore',
    ['--file', 'x'],
    { ...FULL, BACKUP_KEY: undefined },
    /BACKUP_KEY/,
  ],
  ['restore of a file that does not exist', 'restore', ['--file', 'no-such.behbak'], FULL, /./],
  ['retention with unknown flag', 'retention', ['--purge-all'], FULL, /purge-all/],
  [
    'retention without MIGRATION_DATABASE_URL',
    'retention',
    [],
    { ...FULL, MIGRATION_DATABASE_URL: undefined },
    /MIGRATION_DATABASE_URL is required/,
  ],
  ['retention that cannot connect', 'retention', [], FULL, /retention failed/],
  [
    'backup that cannot connect (PG_BIN_DIR unset)',
    'backup',
    ['--out', 'x'],
    FULL,
    /backup failed/,
  ],
  [
    'backup that cannot connect (PG_BIN_DIR empty)',
    'backup',
    ['--out', 'x'],
    { ...FULL, PG_BIN_DIR: '' },
    /backup failed/,
  ],
];

for (const [name, cmd, argv, env, re] of cases) {
  test(`NFR-08: CLI refuses fail-closed — ${name}`, async () => {
    const r = await run(cmd, argv, env);
    assert.equal(r.code, 1);
    assert.deepEqual(r.lines, [], 'nothing is printed as a result');
    assert.match(r.err, new RegExp(`^${cmd} failed: `));
    assert.match(r.err, re);
    assert.ok(!r.err.includes(KEY) && !r.err.includes('s3cret-pw'), 'no secret in the error');
  });
}
