// T-26 (A-05, FR-22, FR-23): the daily owner job. Each step runs in its own transaction with the
// owner's ops policies (023–025); a dry run counts what each step would do and changes nothing.
//   1. audit partitions: create the coming months, detach and drop those past the retention (≥ 12);
//   2. end expired sign-in failure windows (writes their count rows);
//   3. delete sign-in codes and verify hits older than 24 hours;
//   4. expire lapsed import previews (and delete their rows);
//   5. erase disabled banks whose contract ended ≥ 12 months ago (ops_purge_bank);
//   6. delete certificates issued ≥ 5 years ago (their verify page then answers "not found").
// The run is audited as one `ops.retention` row with counts only (plus `ops.purge.bank` per bank).
import {
  AUDIT_PARTITIONS_AHEAD,
  auditRetentionSchema,
  CERTIFICATE_RETENTION_YEARS,
  CONTRACT_RETENTION_MONTHS,
  OTP_RETENTION_MS,
} from '@beh/shared';
import type { Sql, TransactionSql } from 'postgres';
import { OpsError } from './backup-crypto.ts';
import { assertOwner, opsTx } from './ops-db.ts';

export interface RetentionOptions {
  now: Date;
  dryRun: boolean;
  auditMonths?: number | string;
  aheadMonths?: number;
}

export interface RetentionReport {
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
}

export function parseAuditMonths(value: number | string | undefined): number {
  const parsed = auditRetentionSchema.safeParse(value === '' ? undefined : value);
  if (!parsed.success)
    throw new OpsError('AUDIT_RETENTION_MONTHS must be a whole number from 12 to 120');
  return parsed.data;
}

async function partitions(tx: TransactionSql, o: RetentionOptions, months: number) {
  const [made] =
    await tx`select audit_partitions_ensure(${o.now}, ${o.aheadMonths ?? AUDIT_PARTITIONS_AHEAD},
                                                         ${o.dryRun}) as n`;
  const [gone] = await tx`select audit_partitions_drop(${o.now}, ${months}, ${o.dryRun}) as names`;
  const [def] = await tx`select count(*)::int as n from audit_log_default`;
  return {
    created: Number(made?.n),
    dropped: (gone?.names ?? []) as string[],
    defaultRows: Number(def?.n),
  };
}

async function repeatWindows(tx: TransactionSql, o: RetentionOptions): Promise<number> {
  if (!o.dryRun) {
    const [r] = await tx`select audit_login_flush(null, null, ${o.now}) as n`;
    return Number(r?.n);
  }
  const [r] = await tx`select count(*)::int as n from audit_login_bursts
                       where repeats > 0 and started_at + interval '15 minutes' <= ${o.now}`;
  return Number(r?.n);
}

async function otpRows(tx: TransactionSql, o: RetentionOptions) {
  const before = new Date(o.now.getTime() - OTP_RETENTION_MS);
  const [a] = o.dryRun
    ? await tx`select count(*)::int as n from otp_challenges where created_at < ${before}`
    : await tx`with d as (delete from otp_challenges where created_at < ${before} returning 1)
               select count(*)::int as n from d`;
  const [b] = o.dryRun
    ? await tx`select count(*)::int as n from otp_verify_hits where created_at < ${before}`
    : await tx`with d as (delete from otp_verify_hits where created_at < ${before} returning 1)
               select count(*)::int as n from d`;
  return { otp: Number(a?.n), verifyHits: Number(b?.n) };
}

async function imports(sql: Sql, o: RetentionOptions): Promise<number> {
  if (o.dryRun) {
    return opsTx(sql, async (tx) => {
      const [r] = await tx`select count(*)::int as n from imports
                           where status = 'pending' and expires_at <= ${o.now}`;
      return Number(r?.n);
    });
  }
  let total = 0;
  for (;;) {
    const n = await opsTx(sql, async (tx) => {
      const [r] = await tx`select imports_sweep(${o.now}, 100) as n`;
      return Number(r?.n);
    });
    total += n;
    if (n < 100) return total;
  }
}

async function banks(sql: Sql, o: RetentionOptions): Promise<{ banks: number; users: number }> {
  // Calendar months in SQL, exactly as ops_purge_bank() re-checks them.
  const due = await opsTx(
    sql,
    (tx) => tx`select id from tenants where purged_at is null and not active
                 and contract_ended_at <= ${o.now}::timestamptz - make_interval(months => ${CONTRACT_RETENTION_MONTHS})
                 order by contract_ended_at`,
  );
  if (o.dryRun) {
    const ids = due.map((r) => String(r.id));
    const [r] = await opsTx(
      sql,
      (tx) =>
        tx`select count(*)::int as n from users where tenant_id = any(${ids}::uuid[]) and purged_at is null`,
    );
    return { banks: due.length, users: Number(r?.n) };
  }
  let users = 0;
  for (const { id } of due) {
    const n = await opsTx(sql, async (tx) => {
      const [r] = await tx`select ops_purge_bank(${id}, ${o.now}) as n`;
      return r?.n;
    });
    users += Number(n ?? 0);
  }
  return { banks: due.length, users };
}

async function certificates(tx: TransactionSql, o: RetentionOptions): Promise<number> {
  const [c] =
    await tx`select ${o.now}::timestamptz - make_interval(years => ${CERTIFICATE_RETENTION_YEARS}) as t`;
  const [r] = o.dryRun
    ? await tx`select count(*)::int as n from certificates where issued_at <= ${c?.t}`
    : await tx`with d as (delete from certificates where issued_at <= ${c?.t} returning 1)
               select count(*)::int as n from d`;
  return Number(r?.n);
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
  };
}

/** Runs every step; refuses to run as the app role or with a retention below 12 months. */
export async function runRetention(sql: Sql, o: RetentionOptions): Promise<RetentionReport> {
  await assertOwner(sql);
  const auditMonths = parseAuditMonths(o.auditMonths);
  const p = await opsTx(sql, (tx) => partitions(tx, o, auditMonths));
  const report: RetentionReport = {
    dryRun: o.dryRun,
    auditMonths,
    partitionsCreated: p.created,
    partitionsDropped: p.dropped,
    defaultRows: p.defaultRows,
    repeatWindows: await opsTx(sql, (tx) => repeatWindows(tx, o)),
    ...(await opsTx(sql, (tx) => otpRows(tx, o))),
    imports: await imports(sql, o),
    ...(await banks(sql, o)),
    certificates: await opsTx(sql, (tx) => certificates(tx, o)),
  };
  if (!o.dryRun) {
    await opsTx(
      sql,
      (tx) => tx`insert into audit_log (action, target, meta)
                 values ('ops.retention', 'job:retention', ${tx.json(auditMeta(report))})`,
    );
  }
  return report;
}
