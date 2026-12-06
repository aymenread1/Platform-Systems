// T-26 (A-05, FR-22, FR-23): the daily owner job. Each step runs in its own transaction with the
// owner's ops policies (023–025); a dry run counts what each step would do and changes nothing.
//   1. audit partitions: create the coming months, detach and drop those past the retention (≥ 12);
//   2. end expired sign-in failure windows (writes their count rows);
//   3. delete sign-in codes and verify hits older than 24 hours;
//   4. expire lapsed import previews (and delete their rows);
//   5. erase disabled banks whose contract ended ≥ 12 months ago (ops_purge_bank);
//   6. delete certificates issued ≥ 5 years ago (their verify page then answers "not found").
// The run is audited as one `ops.retention` row with counts only (plus `ops.purge.bank` per bank).
// The clock is the database's; a failed step is reported and does not skip the next ones; the
// partition DDL waits at most `lock.timeoutMs` per try for its locks (docs/ops/RUNBOOK.md §9).
import {
  AUDIT_PARTITIONS_AHEAD,
  auditRetentionSchema,
  CERTIFICATE_RETENTION_YEARS,
  CONTRACT_RETENTION_MONTHS,
  OTP_RETENTION_MS,
} from '@beh/shared';
import type { Sql, TransactionSql } from 'postgres';
import { OpsError } from './backup-crypto.ts';
import { assertOwner, DDL_LOCK, dbNow, type LockRetry, lockedOpsTx, opsTx } from './ops-db.ts';

export interface RetentionOptions {
  /** Default: the database clock (never the app host's). */
  now?: Date;
  dryRun: boolean;
  auditMonths?: number | string;
  aheadMonths?: number;
  /** Lock wait and retries of the partition DDL (default DDL_LOCK). */
  lock?: LockRetry;
}

export interface RetentionReport {
  now: string;
  dryRun: boolean;
  auditMonths: number;
  partitionsCreated: number;
  partitionsDropped: string[];
  defaultRows: number;
  repeatWindows: number;
  otp: number;
  verifyHits: number;
  imports: number;
  banks: number;
  users: number;
  certificates: number;
  /** Per step: 'ok' or 'failed: <SQLSTATE> <message>'. A failed step does not stop the others. */
  steps: Record<string, string>;
  failed: string[];
}

interface Ctx {
  sql: Sql;
  o: RetentionOptions;
  now: Date;
  mode: string;
  lock: LockRetry;
}

/** One step's transaction: READ ONLY for a dry run. */
const tx = <T>(c: Ctx, fn: (tx: TransactionSql) => Promise<T>) => opsTx(c.sql, fn, c.mode);

export function parseAuditMonths(value: number | string | undefined): number {
  const parsed = auditRetentionSchema.safeParse(value === '' ? undefined : value);
  if (!parsed.success)
    throw new OpsError('AUDIT_RETENTION_MONTHS must be a whole number from 12 to 120');
  return parsed.data;
}

async function createPartitions(c: Ctx): Promise<number> {
  const ahead = c.o.aheadMonths ?? AUDIT_PARTITIONS_AHEAD;
  const [r] = await lockedOpsTx(
    c.sql,
    (t) => t`select audit_partitions_ensure(${c.now}, ${ahead}, ${c.o.dryRun}) as n`,
    c.lock,
    c.mode,
  );
  return Number(r?.n);
}

async function dropPartitions(c: Ctx, months: number): Promise<string[]> {
  const [r] = await lockedOpsTx(
    c.sql,
    (t) => t`select audit_partitions_drop(${c.now}, ${months}, ${c.o.dryRun}) as names`,
    c.lock,
    c.mode,
  );
  return (r?.names ?? []) as string[];
}

async function defaultRows(c: Ctx): Promise<number> {
  const [r] = await tx(c, (t) => t`select count(*)::int as n from audit_log_default`);
  return Number(r?.n);
}

async function repeatWindows(c: Ctx): Promise<number> {
  const [r] = await tx(c, (t) =>
    c.o.dryRun
      ? t`select count(*)::int as n from audit_login_bursts
          where repeats > 0 and started_at + interval '15 minutes' <= ${c.now}`
      : t`select audit_login_flush(null, null, ${c.now}) as n`,
  );
  return Number(r?.n);
}

async function otpRows(c: Ctx) {
  const before = new Date(c.now.getTime() - OTP_RETENTION_MS);
  return tx(c, async (t) => {
    const [a] = c.o.dryRun
      ? await t`select count(*)::int as n from otp_challenges where created_at < ${before}`
      : await t`with d as (delete from otp_challenges where created_at < ${before} returning 1)
                select count(*)::int as n from d`;
    const [b] = c.o.dryRun
      ? await t`select count(*)::int as n from otp_verify_hits where created_at < ${before}`
      : await t`with d as (delete from otp_verify_hits where created_at < ${before} returning 1)
                select count(*)::int as n from d`;
    return { otp: Number(a?.n), verifyHits: Number(b?.n) };
  });
}

async function imports(c: Ctx): Promise<number> {
  if (c.o.dryRun) {
    const [r] = await tx(
      c,
      (t) => t`select count(*)::int as n from imports
               where status = 'pending' and expires_at <= ${c.now}`,
    );
    return Number(r?.n);
  }
  let total = 0;
  for (;;) {
    const [r] = await tx(c, (t) => t`select imports_sweep(${c.now}, 100) as n`);
    const n = Number(r?.n);
    total += n;
    if (n < 100) return total;
  }
}

async function banks(c: Ctx): Promise<{ banks: number; users: number }> {
  // Calendar months in SQL, exactly as ops_purge_bank() re-checks them.
  const due = await tx(
    c,
    (t) => t`select id from tenants where purged_at is null and not active
               and contract_ended_at <= ${c.now}::timestamptz - make_interval(months => ${CONTRACT_RETENTION_MONTHS})
               order by contract_ended_at`,
  );
  if (c.o.dryRun) {
    const ids = due.map((r) => String(r.id));
    const [r] = await tx(
      c,
      (t) =>
        t`select count(*)::int as n from users where tenant_id = any(${ids}::uuid[]) and purged_at is null`,
    );
    return { banks: due.length, users: Number(r?.n) };
  }
  let users = 0;
  for (const { id } of due) {
    const [r] = await tx(c, (t) => t`select ops_purge_bank(${id}, ${c.now}) as n`);
    users += Number(r?.n ?? 0);
  }
  return { banks: due.length, users };
}

async function certificates(c: Ctx): Promise<number> {
  return tx(c, async (t) => {
    const [d] =
      await t`select ${c.now}::timestamptz - make_interval(years => ${CERTIFICATE_RETENTION_YEARS}) as t`;
    const [r] = c.o.dryRun
      ? await t`select count(*)::int as n from certificates where issued_at <= ${d?.t}`
      : await t`with d as (delete from certificates where issued_at <= ${d?.t} returning 1)
                select count(*)::int as n from d`;
    return Number(r?.n);
  });
}

function auditMeta(r: RetentionReport) {
  return {
    auditMonths: r.auditMonths,
    partitionsCreated: r.partitionsCreated,
    partitionsDropped: r.partitionsDropped.length,
    defaultRows: r.defaultRows,
    repeatWindows: r.repeatWindows,
    otp: r.otp,
    verifyHits: r.verifyHits,
    imports: r.imports,
    banks: r.banks,
    users: r.users,
    certificates: r.certificates,
    failedSteps: r.failed.length,
  };
}

/** Runs one step; a failure is recorded (SQLSTATE + message, no row data) and the run goes on. */
async function step<T>(
  steps: Record<string, string>,
  name: string,
  fn: () => Promise<T>,
  empty: T,
): Promise<T> {
  try {
    const value = await fn();
    steps[name] = 'ok';
    return value;
  } catch (e) {
    const err = Object(e) as { code?: unknown; message?: unknown };
    steps[name] = `failed: ${[err.code, err.message].filter(Boolean).join(' ')}`.slice(0, 200);
    return empty;
  }
}

/** Throws (the CLI then exits 1) when any step of the run failed. */
export function assertRetentionOk(r: RetentionReport): void {
  if (r.failed.length) throw new OpsError(`retention steps failed: ${r.failed.join(', ')}`);
}

/**
 * Runs every step, each in its own transaction, the next one even when one fails (see `failed`);
 * refuses to run as the app role or with a retention below 12 months.
 */
export async function runRetention(sql: Sql, o: RetentionOptions): Promise<RetentionReport> {
  await assertOwner(sql);
  const auditMonths = parseAuditMonths(o.auditMonths);
  const mode = o.dryRun ? 'read only' : 'read write';
  const c: Ctx = { sql, o, now: o.now ?? (await dbNow(sql)), mode, lock: o.lock ?? DDL_LOCK };
  const steps: Record<string, string> = {};
  const run = <T>(name: string, fn: () => Promise<T>, empty: T) => step(steps, name, fn, empty);
  const report: RetentionReport = {
    now: c.now.toISOString(),
    dryRun: o.dryRun,
    auditMonths,
    partitionsCreated: await run('partitionsCreate', () => createPartitions(c), 0),
    partitionsDropped: await run('partitionsDrop', () => dropPartitions(c, auditMonths), []),
    defaultRows: await run('defaultRows', () => defaultRows(c), 0),
    repeatWindows: await run('repeatWindows', () => repeatWindows(c), 0),
    ...(await run('otp', () => otpRows(c), { otp: 0, verifyHits: 0 })),
    imports: await run('imports', () => imports(c), 0),
    ...(await run('banks', () => banks(c), { banks: 0, users: 0 })),
    certificates: await run('certificates', () => certificates(c), 0),
    steps,
    failed: [],
  };
  report.failed = Object.keys(steps).filter((k) => steps[k] !== 'ok');
  if (!o.dryRun) {
    await opsTx(
      sql,
      (t) => t`insert into audit_log (action, target, meta)
               values ('ops.retention', 'job:retention', ${t.json(auditMeta(report))})`,
    );
  }
  return report;
}
