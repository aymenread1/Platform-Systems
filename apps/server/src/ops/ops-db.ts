// T-26: database checks shared by the owner jobs (backup, restore, retention).
import { setTimeout as delay } from 'node:timers/promises';
import { BACKUP_FORMAT, type BackupManifest } from '@beh/shared';
import type { Sql, TransactionSql } from 'postgres';
import { OpsError } from './backup-crypto.ts';

type Db = Sql | TransactionSql;

/** Refuses unless the connected role owns the schema (the migration owner, never beh_app). */
export async function assertOwner(sql: Db): Promise<void> {
  const [r] = await sql`
    select coalesce(pg_has_role(current_user, c.relowner, 'USAGE'), false) as owner
    from pg_class c where c.oid = to_regclass('public.audit_log')`;
  if (!r?.owner) {
    throw new OpsError('owner jobs must run as the migration owner role, not the app role');
  }
}

/** Runs `fn` in a transaction where the owner's ops_read / ops_purge policies apply (023). */
export async function opsTx<T>(
  sql: Sql,
  fn: (tx: TransactionSql) => Promise<T>,
  mode = 'read write',
): Promise<T> {
  return (await sql.begin(mode, async (tx) => {
    await tx`select set_config('app.ops', 'on', true)`;
    return fn(tx);
  })) as T;
}

/** How long a DDL step may queue for its locks, and how often it tries again. */
export interface LockRetry {
  timeoutMs: number;
  attempts: number;
  delayMs: number;
}

/** Partition DDL: ≤ 3 s queued per try (inserts queue behind it meanwhile), 3 tries 5 s apart. */
export const DDL_LOCK: LockRetry = { timeoutMs: 3000, attempts: 3, delayMs: 5000 };

/**
 * opsTx with `lock_timeout`: a lock wait longer than `timeoutMs` (55P03) rolls the try back and the
 * whole transaction is retried, at most `attempts` times; any other error is thrown at once.
 */
export async function lockedOpsTx<T>(
  sql: Sql,
  fn: (tx: TransactionSql) => Promise<T>,
  lock: LockRetry,
  mode = 'read write',
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await opsTx(
        sql,
        async (tx) => {
          await tx`select set_config('lock_timeout', ${`${lock.timeoutMs}ms`}, true)`;
          return fn(tx);
        },
        mode,
      );
    } catch (e) {
      if (attempt >= lock.attempts || (Object(e) as { code?: unknown }).code !== '55P03') throw e;
      await delay(lock.delayMs);
    }
  }
}

/** The database clock (the job's single time source, whatever the app host's clock says). */
export async function dbNow(sql: Db): Promise<Date> {
  const [r] = await sql`select now() as t`;
  return new Date(r?.t);
}

/** Forced-RLS tables the owner job cannot read (no ops_read policy): a dump would miss rows. */
export async function missingOpsRead(tx: Db): Promise<string[]> {
  const rows = await tx`
    select c.relname from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and c.relrowsecurity and c.relforcerowsecurity
      and not exists (select 1 from pg_policies p where p.schemaname = 'public'
                      and p.tablename = c.relname and p.policyname = 'ops_read')
    order by 1`;
  return rows.map((r) => String(r.relname));
}

const SAFE_NAME = /^[a-z0-9_]{1,63}$/;

/** Row counts of every table (partitioned parents count all their partitions), O(total rows). */
export async function tableCounts(tx: Db): Promise<Record<string, number>> {
  const names = await tx`
    select c.relname from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') order by 1`;
  const counts: Record<string, number> = {};
  for (const { relname } of names) {
    const name = String(relname);
    if (!SAFE_NAME.test(name)) throw new OpsError(`unexpected table name: ${name}`);
    const [r] = await tx`select count(*)::bigint as n from ${tx(name)}`;
    counts[name] = Number(r?.n);
  }
  return counts;
}

/** The manifest of the database as seen by `tx` (call inside opsTx, in the dump's snapshot). */
export async function collectManifest(tx: Db, pgDump: string, now: Date): Promise<BackupManifest> {
  const [db] = await tx`select current_database() as name`;
  const forced = await tx`select relname from pg_class where relnamespace = 'public'::regnamespace
                          and relkind in ('r', 'p') and relrowsecurity and relforcerowsecurity order by 1`;
  const migrations = await tx`select name from schema_migrations order by name`;
  return {
    format: BACKUP_FORMAT,
    createdAt: now.toISOString(),
    database: String(db?.name),
    pgDump,
    tables: await tableCounts(tx),
    forcedRls: forced.map((r) => String(r.relname)),
    migrations: migrations.map((r) => String(r.name)),
  };
}

export interface AppRole {
  exists: boolean;
  bypassRls: boolean;
  superuser: boolean;
}

export async function appRole(sql: Db, name = 'beh_app'): Promise<AppRole> {
  const [r] = await sql`select rolbypassrls, rolsuper from pg_roles where rolname = ${name}`;
  return { exists: !!r, bypassRls: !!r?.rolbypassrls, superuser: !!r?.rolsuper };
}

function tableProblems(expected: BackupManifest, actual: BackupManifest): string[] {
  const out: string[] = [];
  for (const [t, n] of Object.entries(expected.tables)) {
    const found = actual.tables[t];
    if (found === undefined) out.push(`table missing: ${t}`);
    else if (found !== n) out.push(`row count ${t}: expected ${n}, found ${found}`);
  }
  for (const t of Object.keys(actual.tables)) {
    if (!(t in expected.tables)) out.push(`unexpected table: ${t}`);
  }
  const forced = new Set(actual.forcedRls);
  for (const t of expected.forcedRls) if (!forced.has(t)) out.push(`RLS not forced: ${t}`);
  return out;
}

/**
 * Restored database against the backup's manifest: same tables and row counts, RLS still forced
 * where it was, the app role still without BYPASSRLS / superuser, and the migrations table equal
 * to the manifest with no gap before its newest entry. Empty = sound. O(t + m).
 */
export function compareManifests(
  expected: BackupManifest,
  actual: BackupManifest,
  role: AppRole,
  files: string[],
): string[] {
  const out = tableProblems(expected, actual);
  if (!role.exists) out.push('app role beh_app is missing');
  if (role.bypassRls || role.superuser) out.push('app role beh_app can bypass RLS');
  const applied = new Set(actual.migrations);
  if (actual.migrations.join() !== expected.migrations.join())
    out.push('migrations differ from the backup');
  const newest = expected.migrations.at(-1) ?? '';
  for (const f of files) {
    if (f <= newest && !applied.has(f)) out.push(`migration missing: ${f}`);
  }
  return out;
}
