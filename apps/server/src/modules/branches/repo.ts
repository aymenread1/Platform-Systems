import type { Branch } from '@beh/shared';
import type { TransactionSql } from 'postgres';

// FR-05. Every function runs inside the caller's tenant transaction (inTenant), so RLS limits each
// query to the session's bank; another bank's id matches no row. Branches are never deleted: an
// archived branch keeps its trainees and history for reports and leaves the lists.

interface BranchRow {
  id: string;
  name: string;
  code: string | null;
  trainees: number;
}

interface ManagerRow {
  branch_id: string;
  id: string;
  full_name: string;
}

/** Active branches by name, each with its active trainees and active managers. O(b log b + n + m). */
export async function listActive(tx: TransactionSql): Promise<Branch[]> {
  const rows = await tx<BranchRow[]>`
    select b.id, b.name, b.code,
           (select count(*)::int from users u
             where u.branch_id = b.id and u.role = 'trainee' and u.active) as trainees
    from branches b where b.archived_at is null order by b.name, b.id`;
  const managers = await tx<ManagerRow[]>`
    select m.branch_id, u.id, u.full_name from branch_managers m join users u on u.id = m.user_id
    where u.active and u.role = 'manager'
    order by u.full_name, u.id`;
  const byBranch = new Map<string, Branch['managers']>();
  for (const m of managers) {
    const list = byBranch.get(m.branch_id) ?? [];
    list.push({ id: m.id, fullName: m.full_name });
    byBranch.set(m.branch_id, list);
  }
  return rows.map((r) => ({ ...r, managers: byBranch.get(r.id) ?? [] }));
}

export async function insert(
  tx: TransactionSql,
  tenantId: string,
  b: { name: string; code: string | null },
): Promise<string> {
  const [row] = await tx<Array<{ id: string }>>`
    insert into branches (tenant_id, name, code) values (${tenantId}, ${b.name}, ${b.code})
    returning id`;
  return (row as { id: string }).id;
}

/** Renames an active branch; false when the id is unknown, foreign or archived. */
export async function update(
  tx: TransactionSql,
  id: string,
  b: { name: string; code: string | null },
): Promise<boolean> {
  const rows = await tx`
    update branches set name = ${b.name}, code = ${b.code}
    where id = ${id} and archived_at is null returning id`;
  return rows.length === 1;
}

/** Archives an active branch once; false when unknown, foreign or already archived. */
export async function archive(tx: TransactionSql, id: string, at: Date): Promise<boolean> {
  const rows = await tx`
    update branches set archived_at = ${at} where id = ${id} and archived_at is null returning id`;
  return rows.length === 1;
}

/** Whether `id` is an active (not archived) branch of the session's bank. O(log n). */
export async function isActive(tx: TransactionSql, id: string): Promise<boolean> {
  const rows = await tx`select 1 from branches where id = ${id} and archived_at is null`;
  return rows.length === 1;
}

/** How many of `ids` are active managers of the session's bank. O(k log n). */
export async function countManagers(tx: TransactionSql, ids: readonly string[]): Promise<number> {
  const [row] = await tx<Array<{ n: number }>>`
    select count(*)::int as n from users
    where id = any(${ids as string[]}::uuid[]) and role = 'manager' and active`;
  return (row as { n: number }).n;
}

/** Replaces the managers of one branch. O(k log n). */
export async function setManagers(
  tx: TransactionSql,
  tenantId: string,
  branchId: string,
  ids: readonly string[],
): Promise<void> {
  await tx`delete from branch_managers where branch_id = ${branchId}`;
  if (ids.length === 0) return;
  await tx`
    insert into branch_managers (user_id, branch_id, tenant_id)
    select u, ${branchId}::uuid, ${tenantId}::uuid from unnest(${ids as string[]}::uuid[]) as u`;
}
