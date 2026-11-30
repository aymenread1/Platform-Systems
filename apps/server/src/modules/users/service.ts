import { LAST_ADMIN, type User, type UserInput, userSchema } from '@beh/shared';
import type { FastifyRequest } from 'fastify';
import type { TransactionSql } from 'postgres';
import { ConflictError } from '../../db/conflict.ts';
import { audit } from '../audit/service.ts';
import { NotFoundError } from '../auth/session.ts';
import * as branches from '../branches/repo.ts';
import * as repo from './repo.ts';

// FR-06 rules, each inside the caller's tenant transaction:
// - seat limit: the seat triggers (011 for updates, 012 once per insert statement) on every write
//   that makes an active trainee; they lock the bank row, so it is race-free (409 SEATS_FULL);
// - last bank admin: the bank row is locked (repo.lockBank) before the other active admins are
//   counted, so two admins disabling each other at once cannot both succeed (409 LAST_ADMIN);
// - a new branch must be an active branch of this bank (422 otherwise); an unchanged branch may
//   stay archived, so editing a trainee of an archived branch keeps working;
// - platform_admin and another bank are not expressible: the schema allows three roles and no
//   tenant field, and the bank always comes from the session.

export const toUser = (r: repo.UserRow): User =>
  userSchema.parse({
    id: r.id,
    fullName: r.full_name,
    email: r.email,
    role: r.role,
    branchId: r.branch_id,
    branchName: r.branch_name,
    employeeNo: r.employee_no,
    active: r.active,
  });

const target = (id: string) => `user:${id}`;

async function load(tx: TransactionSql, id: string): Promise<repo.UserRow> {
  const row = await repo.get(tx, id);
  if (!row) throw new NotFoundError();
  return row;
}

/** Throws LAST_ADMIN when `cur` is the last active bank admin and the change removes it. */
async function keepOneAdmin(tx: TransactionSql, cur: repo.UserRow, stays: boolean): Promise<void> {
  if (cur.role !== 'bank_admin' || !cur.active || stays) return;
  if ((await repo.otherActiveAdmins(tx, cur.id)) === 0) throw new ConflictError(LAST_ADMIN);
}

async function branchOk(tx: TransactionSql, next: string | null, cur: string | null) {
  return next === null || next === cur || (await branches.isActive(tx, next));
}

/** Creates a user; null when the branch is not an active branch of this bank. */
export async function create(
  tx: TransactionSql,
  req: FastifyRequest,
  tenantId: string,
  input: UserInput,
): Promise<User | null> {
  if (!(await branchOk(tx, input.branchId, null))) return null;
  // The bank row is locked before the insert (as every writer of the bank does), so an import
  // holding that lock and this insert never wait on each other in opposite order (no deadlock).
  await repo.lockBank(tx);
  const id = await repo.insert(tx, tenantId, input);
  await audit(tx, req, { action: 'user.create', target: target(id), meta: { role: input.role } });
  return toUser(await load(tx, id));
}

/** Replaces the editable fields; null when the new branch is not active. 404 unknown or foreign. */
export async function update(
  tx: TransactionSql,
  req: FastifyRequest,
  id: string,
  input: UserInput,
): Promise<User | null> {
  await repo.lockBank(tx);
  const cur = await load(tx, id);
  if (!(await branchOk(tx, input.branchId, cur.branch_id))) return null;
  await keepOneAdmin(tx, cur, input.role === 'bank_admin');
  await repo.update(tx, id, input);
  await audit(tx, req, { action: 'user.update', target: target(id), meta: { role: input.role } });
  return toUser(await load(tx, id));
}

/** Disables (sessions end at once, 003 trigger) or enables; a no-op change is not audited. */
export async function setActive(
  tx: TransactionSql,
  req: FastifyRequest,
  id: string,
  active: boolean,
): Promise<User> {
  await repo.lockBank(tx);
  const cur = await load(tx, id);
  if (cur.active === active) return toUser(cur);
  await keepOneAdmin(tx, cur, active);
  // Audited first: disabling oneself ends one's own session, which audit_bank must still find.
  await audit(tx, req, { action: active ? 'user.enable' : 'user.disable', target: target(id) });
  await repo.setActive(tx, id, active);
  return toUser(await load(tx, id));
}
