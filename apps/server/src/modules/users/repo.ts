import type { UserInput, UserQuery } from '@beh/shared';
import type { TransactionSql } from 'postgres';

// FR-06. Every function runs inside the caller's tenant transaction (inTenant): RLS limits each
// query to the session's bank, so another bank's id matches no row. The seat limit is enforced by
// the users_seat_guard trigger (011) on every write; the last-admin rule by lockBank + count here.
// An anonymised trainee (FR-23, 018) is no longer a user of the bank: list and get skip the row,
// so editing, enabling or disabling it answers 404.

export interface UserRow {
  id: string;
  full_name: string;
  email: string;
  role: 'trainee' | 'manager' | 'bank_admin';
  branch_id: string | null;
  branch_name: string | null;
  employee_no: string | null;
  active: boolean;
}

const COLUMNS = (tx: TransactionSql) => tx`
  u.id, u.full_name, u.email::text as email, u.role::text as role, u.branch_id,
  b.name as branch_name, u.employee_no, u.active`;

/** `%text%` for ILIKE with \, % and _ taken literally. O(n). */
export const likePattern = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

function where(tx: TransactionSql, q: UserQuery) {
  const pat = q.q ? likePattern(q.q) : null;
  return tx`
    where u.anonymized_at is null
    ${pat ? tx`and (u.full_name ilike ${pat} or u.email::text ilike ${pat} or u.employee_no ilike ${pat})` : tx``}
    ${q.branch ? tx`and u.branch_id = ${q.branch}` : tx``}
    ${q.role ? tx`and u.role = ${q.role}::user_role` : tx``}
    ${q.active ? tx`and u.active = ${q.active === 'true'}` : tx``}`;
}

/** One page, newest first, and the number of matches. O(n) for a search, O(log n + limit) else. */
export async function list(
  tx: TransactionSql,
  q: UserQuery,
): Promise<{ rows: UserRow[]; total: number }> {
  const rows = await tx<UserRow[]>`
    select ${COLUMNS(tx)} from users u left join branches b on b.id = u.branch_id
    ${where(tx, q)} order by u.created_at desc, u.id limit ${q.limit} offset ${q.offset}`;
  const [count] = await tx<Array<{ n: number }>>`
    select count(*)::int as n from users u ${where(tx, q)}`;
  return { rows, total: (count as { n: number }).n };
}

export async function get(tx: TransactionSql, id: string): Promise<UserRow | undefined> {
  const [row] = await tx<UserRow[]>`
    select ${COLUMNS(tx)} from users u left join branches b on b.id = u.branch_id
    where u.id = ${id} and u.anonymized_at is null`;
  return row;
}

/**
 * Locks the session's bank row. Every rule that counts users of the bank (seats, last admin) runs
 * after this lock, so concurrent writers of one bank are serialised and each sees the last commit.
 */
export async function lockBank(tx: TransactionSql): Promise<{ seat_limit: number }> {
  const [row] = await tx<Array<{ seat_limit: number }>>`
    select seat_limit from tenants where id = current_tenant_id() for no key update`;
  return row as { seat_limit: number };
}

/** Active bank admins of the session's bank other than `id`. O(n). */
export async function otherActiveAdmins(tx: TransactionSql, id: string): Promise<number> {
  const [row] = await tx<Array<{ n: number }>>`
    select count(*)::int as n from users where role = 'bank_admin' and active and id <> ${id}`;
  return (row as { n: number }).n;
}

/** Seats in use (active trainees) and the bank's limit. O(log n + k) on the partial index. */
export async function seats(tx: TransactionSql): Promise<{ used: number; limit: number }> {
  const [row] = await tx<Array<{ used: number; limit: number }>>`
    select tenant_seats_used(id) as used, seat_limit as "limit" from tenants
    where id = current_tenant_id()`;
  return row as { used: number; limit: number };
}

export async function insert(tx: TransactionSql, tenantId: string, u: UserInput): Promise<string> {
  const [row] = await tx<Array<{ id: string }>>`
    insert into users (tenant_id, email, full_name, role, branch_id, employee_no)
    values (${tenantId}, ${u.email}, ${u.fullName}, ${u.role}::user_role, ${u.branchId},
            ${u.employeeNo})
    returning id`;
  return (row as { id: string }).id;
}

export async function update(tx: TransactionSql, id: string, u: UserInput): Promise<void> {
  await tx`
    update users set email = ${u.email}, full_name = ${u.fullName}, role = ${u.role}::user_role,
                     branch_id = ${u.branchId}, employee_no = ${u.employeeNo}
    where id = ${id}`;
}

export async function setActive(tx: TransactionSql, id: string, active: boolean): Promise<void> {
  await tx`update users set active = ${active} where id = ${id}`;
}

/** Removes the user's branch assignments (no longer an active manager). O(k log n). */
export async function dropManagerships(tx: TransactionSql, id: string): Promise<void> {
  await tx`delete from branch_managers where user_id = ${id}`;
}
