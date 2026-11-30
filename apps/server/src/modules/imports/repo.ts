import type { Sql, TransactionSql } from 'postgres';
import type { BranchRef, RowDraft } from './validate.ts';

// FR-07. Every function runs inside the caller's tenant transaction (inTenant): RLS limits each
// query to the session's bank, so another bank's import id matches no row. Rows are written and
// read in batches (unnest / one select), never one statement per row.

export interface ImportRow {
  id: string;
  status: 'pending' | 'committed' | 'expired';
  total: number;
  valid: number;
  invalid: number;
  seats_needed: number;
  new_branches: string[];
  expires_at: Date;
  result: { created: number; branches: number } | null;
}

export interface NewImport {
  tenantId: string;
  createdBy: string;
  rows: readonly RowDraft[];
  valid: number;
  seatsNeeded: number;
  newBranches: readonly string[];
  now: Date;
  expiresAt: Date;
}

/** Pending previews a bank may keep; an upload beyond it expires the oldest. */
export const PENDING_MAX = 3;
/** Lapsed previews of any bank expired by one request's sweep. */
export const SWEEP_BATCH = 20;

async function drop(tx: TransactionSql, gone: ReadonlyArray<{ id: string }>): Promise<void> {
  if (gone.length === 0) return;
  await tx`delete from import_rows where import_id = any(${gone.map((g) => g.id)}::uuid[])`;
}

/** Marks the bank's lapsed previews expired and deletes their rows. O(k log n). */
export async function expire(tx: TransactionSql, now: Date): Promise<void> {
  await drop(
    tx,
    await tx<Array<{ id: string }>>`
      update imports set status = 'expired' where status = 'pending' and expires_at <= ${now}
      returning id`,
  );
}

/** Expires all but the newest `keep` pending previews of the bank, rows deleted. O(k log n). */
export async function keepNewest(tx: TransactionSql, keep: number): Promise<void> {
  await drop(
    tx,
    await tx<Array<{ id: string }>>`
      update imports set status = 'expired'
      where id in (select id from imports where status = 'pending' order by seq desc offset ${keep})
      returning id`,
  );
}

/** Expires up to SWEEP_BATCH lapsed previews of any bank (014 imports_sweep). O(log n + k). */
export async function sweep(sql: Sql, now: Date): Promise<number> {
  const [row] = await sql<Array<{ n: number }>>`
    select imports_sweep(${now}, ${SWEEP_BATCH}) as n`;
  return (row as { n: number }).n;
}

/** Every branch of the bank, archived included (archived names cannot be reused). O(b). */
export function branches(tx: TransactionSql): Promise<BranchRef[]> {
  return tx<BranchRef[]>`
    select id, name, code, archived_at is not null as archived from branches order by name, id`;
}

/** Which of `emails` are registered on the platform (any bank). O(k log n). */
export async function taken(tx: TransactionSql, emails: readonly string[]): Promise<Set<string>> {
  if (emails.length === 0) return new Set();
  const rows = await tx<Array<{ e: string }>>`
    select e::text as e from emails_registered(${emails as string[]}::citext[]) as e`;
  return new Set(rows.map((r) => r.e));
}

/** Stores a preview and its rows; returns its id. O(n). */
export async function insert(tx: TransactionSql, imp: NewImport): Promise<string> {
  const total = imp.rows.length;
  const [row] = await tx<Array<{ id: string }>>`
    insert into imports (tenant_id, created_by, total, valid, invalid, seats_needed, new_branches,
                         created_at, expires_at)
    values (${imp.tenantId}, ${imp.createdBy}, ${total}, ${imp.valid}, ${total - imp.valid},
            ${imp.seatsNeeded}, ${imp.newBranches as string[]}::text[], ${imp.now},
            ${imp.expiresAt})
    returning id`;
  const id = (row as { id: string }).id;
  const r = imp.rows;
  await tx`
    insert into import_rows (import_id, tenant_id, row_no, full_name, email, role, branch,
                             employee_no, reasons)
    select ${id}::uuid, ${imp.tenantId}::uuid, t.row_no, t.full_name, t.email, t.role, t.branch,
           t.employee_no, coalesce(string_to_array(nullif(t.reasons, ''), ','), '{}')
    from unnest(${r.map((x) => x.row)}::int[], ${r.map((x) => x.fullName)}::text[],
                ${r.map((x) => x.email)}::text[], ${r.map((x) => x.role)}::text[],
                ${r.map((x) => x.branch) as string[]}::text[],
                ${r.map((x) => x.employeeNo) as string[]}::text[],
                ${r.map((x) => x.reasons.join(','))}::text[])
      as t(row_no, full_name, email, role, branch, employee_no, reasons)`;
  return id;
}

/** The import, optionally locked for its commit. */
export async function get(
  tx: TransactionSql,
  id: string,
  lock = false,
): Promise<ImportRow | undefined> {
  const [row] = await tx<ImportRow[]>`
    select id, status, total, valid, invalid, seats_needed, new_branches, expires_at, result
    from imports where id = ${id} ${lock ? tx`for update` : tx``}`;
  return row;
}

/** One page of error rows in row order. O(log n + limit) on the partial index. */
export function errorRows(
  tx: TransactionSql,
  id: string,
  offset: number,
  limit: number,
): Promise<RowDraft[]> {
  return tx<RowDraft[]>`
    select row_no as row, full_name as "fullName", email, role, branch,
           employee_no as "employeeNo", reasons
    from import_rows where import_id = ${id} and cardinality(reasons) > 0
    order by row_no limit ${limit} offset ${offset}`;
}

/** The valid rows of an import, in row order. O(n). */
export function validRows(tx: TransactionSql, id: string): Promise<RowDraft[]> {
  return tx<RowDraft[]>`
    select row_no as row, full_name as "fullName", email, role, branch,
           employee_no as "employeeNo", reasons
    from import_rows where import_id = ${id} and cardinality(reasons) = 0 order by row_no`;
}

/** Creates branches by name in one statement; returns how many. O(k). */
export async function insertBranches(
  tx: TransactionSql,
  tenantId: string,
  names: readonly string[],
): Promise<number> {
  if (names.length === 0) return 0;
  const rows = await tx`
    insert into branches (tenant_id, name)
    select ${tenantId}::uuid, n from unnest(${names as string[]}::text[]) as n
    returning id`;
  return rows.length;
}

export interface NewUser {
  email: string;
  fullName: string;
  role: string;
  branchId: string | null;
  employeeNo: string | null;
}

/**
 * Inserts all users in one statement (the 012 statement trigger checks the seats once). A taken
 * address (23505) or a full bank (23514) aborts the whole statement, so nothing is created. O(n).
 */
export async function insertUsers(
  tx: TransactionSql,
  tenantId: string,
  users: readonly NewUser[],
): Promise<number> {
  const u = users;
  const rows = await tx`
    insert into users (tenant_id, email, full_name, role, branch_id, employee_no)
    select ${tenantId}::uuid, t.email, t.full_name, t.role::user_role, t.branch_id, t.employee_no
    from unnest(${u.map((x) => x.email)}::text[], ${u.map((x) => x.fullName)}::text[],
                ${u.map((x) => x.role)}::text[], ${u.map((x) => x.branchId) as string[]}::uuid[],
                ${u.map((x) => x.employeeNo) as string[]}::text[])
      as t(email, full_name, role, branch_id, employee_no)
    returning id`;
  return rows.length;
}

/** Records the result and deletes the rows (personal data no longer needed). O(n). */
export async function markCommitted(
  tx: TransactionSql,
  id: string,
  now: Date,
  result: { created: number; branches: number },
): Promise<void> {
  await tx`
    update imports set status = 'committed', committed_at = ${now},
                       result = ${JSON.stringify(result)}::text::jsonb
    where id = ${id}`;
  await tx`delete from import_rows where import_id = ${id}`;
}
