import {
  IMPORT_EXPIRED,
  IMPORT_NEW_BRANCHES_SHOWN,
  IMPORT_NOTHING,
  IMPORT_STALE,
  IMPORT_TTL_MS,
  type ImportPage,
  type ImportPreview,
  importPreviewSchema,
  SEATS_FULL,
} from '@beh/shared';
import type { FastifyRequest } from 'fastify';
import type { TransactionSql } from 'postgres';
import { ConflictError } from '../../db/conflict.ts';
import { audit } from '../audit/service.ts';
import { currentSession, NotFoundError } from '../auth/session.ts';
import * as users from '../users/repo.ts';
import type { ImportRecord } from './parse.ts';
import * as repo from './repo.ts';
import { branchIndex, checkRow, type RowDraft, resolve } from './validate.ts';

// FR-07, each step inside the caller's tenant transaction:
// - upload: rows checked (validate.ts) against the bank's branches and the platform's addresses,
//   stored as a preview; users is not touched; the bank keeps at most 3 pending previews (the
//   oldest beyond that is expired and its rows deleted);
// - commit: the import row is locked (FOR UPDATE), so concurrent commits queue and the later ones
//   find it committed and return the same result (idempotent); then the bank row is locked and
//   the valid rows are checked again against the current state (an address registered meanwhile,
//   a branch archived meanwhile → 409 IMPORT_STALE; not enough seats → 409 SEATS_FULL); then
//   missing branches and all users are inserted in one statement each. Any failure rolls back
//   the whole transaction: every valid row or nothing.

const FIRST_PAGE: ImportPage = { offset: 0, limit: 50 };
const target = (id: string) => `import:${id}`;

const isValid = (r: RowDraft) => r.reasons.length === 0;

/**
 * The preview answer with one page of error rows (none once committed or expired). Callers expire
 * the bank's lapsed previews first (routes.ts retain), so the stored status is current.
 */
export async function preview(
  tx: TransactionSql,
  imp: repo.ImportRow,
  page: ImportPage,
): Promise<ImportPreview> {
  const status = imp.status;
  const items =
    status === 'pending' ? await repo.errorRows(tx, imp.id, page.offset, page.limit) : [];
  const seats = await users.seats(tx);
  return importPreviewSchema.parse({
    id: imp.id,
    status,
    expiresAt: imp.expires_at.toISOString(),
    total: imp.total,
    valid: imp.valid,
    invalid: imp.invalid,
    newBranches: {
      count: imp.new_branches.length,
      names: imp.new_branches.slice(0, IMPORT_NEW_BRANCHES_SHOWN),
    },
    seats: { ...seats, needed: imp.seats_needed },
    errors: {
      items: items.map((r) => ({
        row: r.row,
        fullName: r.fullName,
        email: r.email,
        reasons: r.reasons,
      })),
      total: imp.invalid,
      offset: page.offset,
      limit: page.limit,
    },
    result: imp.result,
  });
}

/** The import of the session's bank; unknown or another bank's → 404. */
export async function load(tx: TransactionSql, id: string, lock = false): Promise<repo.ImportRow> {
  const imp = await repo.get(tx, id, lock);
  if (!imp) throw new NotFoundError();
  return imp;
}

/** Checks the rows and stores the preview; nothing is written to users. O(n). */
export async function upload(
  tx: TransactionSql,
  req: FastifyRequest,
  records: readonly ImportRecord[],
): Promise<ImportPreview> {
  const s = currentSession(req);
  const now = req.server.sessionDeps.now();
  await repo.expire(tx, now);
  // At most PENDING_MAX previews per bank: this upload replaces the oldest beyond that.
  await repo.keepNewest(tx, repo.PENDING_MAX - 1);
  const drafts = records.map(checkRow);
  const emails = new Set(drafts.filter((d) => !d.reasons.includes('email')).map((d) => d.email));
  const res = resolve(drafts, await repo.branches(tx), await repo.taken(tx, [...emails]));
  const valid = res.rows.filter(isValid).length;
  const id = await repo.insert(tx, {
    tenantId: s.tenantId as string,
    createdBy: s.userId,
    rows: res.rows,
    valid,
    seatsNeeded: res.seatsNeeded,
    newBranches: [...res.newBranches.values()],
    now,
    expiresAt: new Date(now.getTime() + IMPORT_TTL_MS),
  });
  const meta = { rows: res.rows.length, valid, invalid: res.rows.length - valid };
  await audit(tx, req, { action: 'import.upload', target: target(id), meta });
  return preview(tx, await load(tx, id), FIRST_PAGE);
}

/** Applies the valid rows of a pending preview, all or nothing (see above). */
export async function commit(
  tx: TransactionSql,
  req: FastifyRequest,
  id: string,
): Promise<ImportPreview> {
  const now = req.server.sessionDeps.now();
  const imp = await load(tx, id, true);
  if (imp.status === 'committed') return preview(tx, imp, FIRST_PAGE);
  // Lapsed previews were expired just before, with the same clock (routes.ts retain).
  if (imp.status === 'expired') throw new ConflictError(IMPORT_EXPIRED);
  if (imp.valid === 0) throw new ConflictError(IMPORT_NOTHING);
  await users.lockBank(tx);
  const result = await apply(tx, currentSession(req).tenantId as string, id);
  await repo.markCommitted(tx, id, now, result);
  await audit(tx, req, { action: 'import.commit', target: target(id), meta: result });
  return preview(tx, await load(tx, id), FIRST_PAGE);
}

/** Re-checks the valid rows, then inserts branches and users. Caller holds the bank lock. O(n). */
async function apply(tx: TransactionSql, tenantId: string, id: string) {
  const drafts = await repo.validRows(tx, id);
  const res = resolve(
    drafts,
    await repo.branches(tx),
    await repo.taken(
      tx,
      drafts.map((d) => d.email),
    ),
  );
  if (!res.rows.every(isValid)) throw new ConflictError(IMPORT_STALE);
  const seats = await users.seats(tx);
  if (seats.used + res.seatsNeeded > seats.limit) throw new ConflictError(SEATS_FULL);
  const branches = await repo.insertBranches(tx, tenantId, [...res.newBranches.values()]);
  const index = branchIndex(await repo.branches(tx));
  const created = await repo.insertUsers(
    tx,
    tenantId,
    res.rows.map((r) => ({
      email: r.email,
      fullName: r.fullName,
      role: r.role,
      branchId: r.branch === null ? null : (index.find(r.branch)?.id ?? null),
      employeeNo: r.employeeNo,
    })),
  );
  return { created, branches };
}
