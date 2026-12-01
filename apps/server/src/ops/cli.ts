// T-26: entry points of the owner jobs (scripts/backup.ts, restore.ts, retention.ts). Connection
// URLs and the key come from the environment only (never argv, which other local users can read).
//   backup    --out <file>                          MIGRATION_DATABASE_URL, BACKUP_KEY
//   restore   --file <file> [--wipe] [--confirm db]  RESTORE_DATABASE_URL, BACKUP_KEY
//   retention [--dry-run]                           MIGRATION_DATABASE_URL, AUDIT_RETENTION_MONTHS
import { parseArgs } from 'node:util';
import postgres from 'postgres';
import { runBackup } from './backup.ts';
import { OpsError, parseBackupKey } from './backup-crypto.ts';
import { runRestore } from './restore.ts';
import { assertRetentionOk, runRetention } from './retention.ts';

export type Command = 'backup' | 'restore' | 'retention';
type Env = Record<string, string | undefined>;
type Out = (line: string) => void;

function need(env: Env, name: string): string {
  const v = env[name];
  if (!v) throw new OpsError(`${name} is required`);
  return v;
}

async function backup(argv: string[], env: Env, out: Out): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { out: { type: 'string' } }, strict: true });
  if (!values.out) throw new OpsError('--out <file> is required');
  const r = await runBackup({
    sourceUrl: need(env, 'MIGRATION_DATABASE_URL'),
    outFile: values.out,
    key: parseBackupKey(env.BACKUP_KEY),
    pgBinDir: env.PG_BIN_DIR || undefined,
  });
  const rows = Object.values(r.manifest.tables).reduce((a, b) => a + b, 0);
  out(
    JSON.stringify({ file: r.file, bytes: r.bytes, ms: r.ms, database: r.manifest.database, rows }),
  );
}

async function restore(argv: string[], env: Env, out: Out): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: { file: { type: 'string' }, wipe: { type: 'boolean' }, confirm: { type: 'string' } },
    strict: true,
  });
  if (!values.file) throw new OpsError('--file <file> is required');
  const r = await runRestore({
    file: values.file,
    key: parseBackupKey(env.BACKUP_KEY),
    targetUrl: need(env, 'RESTORE_DATABASE_URL'),
    wipe: values.wipe,
    confirm: values.confirm,
    pgBinDir: env.PG_BIN_DIR || undefined,
  });
  out(JSON.stringify({ target: r.target, ms: r.ms, pending: r.pending, result: 'ok' }));
}

async function retention(argv: string[], env: Env, out: Out): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: { 'dry-run': { type: 'boolean' } },
    strict: true,
  });
  const sql = postgres(need(env, 'MIGRATION_DATABASE_URL'), { max: 1, onnotice: () => undefined });
  try {
    const r = await runRetention(sql, {
      dryRun: !!values['dry-run'],
      auditMonths: env.AUDIT_RETENTION_MONTHS,
    });
    out(JSON.stringify(r));
    assertRetentionOk(r); // the report is printed either way; a failed step exits 1
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const COMMANDS = { backup, restore, retention };

/** Runs one job; returns the process exit code (0 ok, 1 refused or failed). */
export async function main(
  cmd: Command,
  argv: string[],
  env: Env,
  out: Out,
  err: Out,
): Promise<number> {
  try {
    await COMMANDS[cmd](argv, env, out);
    return 0;
  } catch (e) {
    err(`${cmd} failed: ${String(e)}`);
    return 1;
  }
}
