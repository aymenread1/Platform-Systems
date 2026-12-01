// T-26 (NFR-08): restore of an encrypted backup into a fresh database, then integrity checks.
//   1. copy the file privately and authenticate the copy (tag over header, manifest and dump)
//      before touching any DB; only that verified copy is read again (no swap between passes);
//   2. refuse unsafe targets (restoreGuard);
//   3. stream-decrypt into `pg_restore --single-transaction --exit-on-error`;
//   4. compare the restored database with the manifest (compareManifests).
import { readdir } from 'node:fs/promises';
import type { BackupManifest } from '@beh/shared';
import postgres, { type Sql } from 'postgres';
import { defaultMigrationsDir } from '../db/migrate.ts';
import { OpsError } from './backup-crypto.ts';
import { decryptStream, verifiedCopy } from './backup-file.ts';
import { appRole, collectManifest, compareManifests, opsTx } from './ops-db.ts';
import { pgEnv, pgTool, runTool } from './pg-tools.ts';

export interface GuardInput {
  target: string;
  source: string;
  confirm?: string;
  wipe: boolean;
  empty: boolean;
}

const SCRATCH = /_(test|restore)$/;

/**
 * Why a restore into `target` is refused, or null. A database not named *_test / *_restore, or the
 * backup's own source, needs `confirm` equal to its name. A non-empty target needs `wipe`, and only
 * a scratch database is ever wiped (production restores go to a new, empty database).
 */
export function restoreGuard(g: GuardInput): string | null {
  const scratch = SCRATCH.test(g.target);
  const confirmed = g.confirm === g.target;
  if (g.target === g.source && !confirmed) {
    return `target ${g.target} is the backup's source database: pass --confirm ${g.target}`;
  }
  if (!scratch && !confirmed) {
    return `target ${g.target} is not a scratch database (*_test, *_restore): pass --confirm ${g.target}`;
  }
  if (!g.empty && !g.wipe)
    return `target ${g.target} is not empty: pass --wipe (scratch databases only)`;
  if (!g.empty && !scratch)
    return `refusing to wipe ${g.target}: only *_test / *_restore databases`;
  return null;
}

export interface RestoreOptions {
  file: string;
  key: Buffer;
  targetUrl: string;
  confirm?: string;
  wipe?: boolean;
  pgBinDir?: string;
  migrationsDir?: string;
}

export interface RestoreResult {
  manifest: BackupManifest;
  target: string;
  pending: string[];
  ms: { verify: number; restore: number; check: number; total: number };
}

async function targetState(sql: Sql): Promise<{ name: string; owner: boolean; empty: boolean }> {
  const [r] = await sql`
    select current_database() as name,
           pg_has_role(current_user, d.datdba, 'USAGE') as owner,
           not exists (select 1 from pg_class c where c.relnamespace = 'public'::regnamespace) as empty
    from pg_database d where d.datname = current_database()`;
  return { name: String(r?.name), owner: !!r?.owner, empty: !!r?.empty };
}

async function wipe(sql: Sql): Promise<void> {
  await sql.unsafe(`drop schema public cascade;
    create schema public authorization pg_database_owner;
    grant usage on schema public to public`);
}

/** Restored database checked against the manifest; throws OpsError listing every problem. */
export async function checkRestored(
  sql: Sql,
  manifest: BackupManifest,
  files: string[],
): Promise<string[]> {
  const actual = await opsTx(
    sql,
    (tx) => collectManifest(tx, manifest.pgDump, new Date()),
    'read only',
  );
  const problems = compareManifests(manifest, actual, await appRole(sql), files);
  if (problems.length) throw new OpsError(`integrity check failed: ${problems.join('; ')}`);
  const newest = manifest.migrations.at(-1) ?? '';
  return files.filter((f) => f > newest);
}

export async function migrationFiles(dir = defaultMigrationsDir): Promise<string[]> {
  return (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
}

async function restoreInto(sql: Sql, o: RestoreOptions, manifest: BackupManifest): Promise<string> {
  const state = await targetState(sql);
  if (!state.owner) throw new OpsError(`the restore role does not own ${state.name}`);
  const reason = restoreGuard({
    target: state.name,
    source: manifest.database,
    confirm: o.confirm,
    wipe: !!o.wipe,
    empty: state.empty,
  });
  if (reason) throw new OpsError(reason);
  if (!state.empty) await wipe(sql);
  return state.name;
}

export async function runRestore(o: RestoreOptions): Promise<RestoreResult> {
  const t0 = performance.now();
  const copy = await verifiedCopy(o.file, o.key);
  const { info, manifest } = copy;
  const t1 = performance.now();
  const sql = postgres(o.targetUrl, { max: 1, onnotice: () => undefined });
  try {
    const target = await restoreInto(sql, o, manifest);
    const args = ['--single-transaction', '--exit-on-error', '--no-password', `--dbname=${target}`];
    const run = runTool(
      pgTool('pg_restore', o.pgBinDir),
      args,
      pgEnv(o.targetUrl),
      decryptStream(copy.file, o.key, info),
    );
    await run.done;
    const t2 = performance.now();
    const pending = await checkRestored(sql, manifest, await migrationFiles(o.migrationsDir));
    const t3 = performance.now();
    const ms = (a: number, b: number) => Math.round(b - a);
    return {
      manifest,
      target,
      pending,
      ms: { verify: ms(t0, t1), restore: ms(t1, t2), check: ms(t2, t3), total: ms(t0, t3) },
    };
  } finally {
    await sql.end({ timeout: 5 });
    await copy.dispose();
  }
}
