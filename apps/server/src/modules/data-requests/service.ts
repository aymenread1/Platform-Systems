import {
  ANONYMIZE_CONFIRM,
  ANONYMIZE_ROLE,
  DATA_EXPORT_CAP,
  DATA_EXPORT_FORMAT,
  type DataExport,
  dataExportSchema,
} from '@beh/shared';
import type { FastifyRequest } from 'fastify';
import type { TransactionSql } from 'postgres';
import { ConflictError } from '../../db/conflict.ts';
import { audit } from '../audit/service.ts';
import { clientKey } from '../auth/service.ts';
import { currentSession, NotFoundError } from '../auth/session.ts';
import * as repo from './repo.ts';

/** 422 with a problem type: the confirmation does not match. */
export class ConfirmMismatchError extends Error {
  readonly type = ANONYMIZE_CONFIRM;
}

/**
 * Cuts each list to its newest `cap` rows (the repo fetched cap + 1, oldest first) and names the
 * lists that were cut. O(lists).
 */
export function capLists(
  lists: Record<string, unknown[]>,
  cap: number,
): { lists: Record<string, unknown[]>; truncated: string[] } {
  const out: Record<string, unknown[]> = {};
  const truncated: string[] = [];
  for (const [name, rows] of Object.entries(lists)) {
    if (rows.length > cap) truncated.push(name);
    out[name] = rows.length > cap ? rows.slice(rows.length - cap) : rows;
  }
  return { lists: out, truncated };
}

/**
 * FR-23 access request: everything held about one live user of the bank, as one validated
 * document, audited `data.export` (ids only) in the same transaction. Unknown, foreign or
 * anonymised → 404. O(Σ rows), each list ≤ cap.
 */
export async function exportUser(
  tx: TransactionSql,
  req: FastifyRequest,
  id: string,
  cap = DATA_EXPORT_CAP,
): Promise<DataExport> {
  const subject = await repo.subject(tx, id);
  if (!subject) throw new NotFoundError();
  const now = req.server.sessionDeps.now();
  const named = repo.lists(tx, id, cap);
  const names = Object.keys(named) as Array<keyof typeof named>;
  const rows = await Promise.all(names.map((n) => named[n]));
  const fetched = Object.fromEntries(names.map((n, i) => [n, rows[i] as unknown[]]));
  const { lists, truncated } = capLists(fetched, cap);
  const priv = await repo.privateParts(tx, currentSession(req).id, now, id, cap);
  if (priv.auditTruncated === true) truncated.push('auditEvents');
  if (priv.auditAboutTruncated === true) truncated.push('auditAbout');
  await audit(tx, req, { action: 'data.export', target: `user:${id}` });
  return dataExportSchema.parse({
    format: DATA_EXPORT_FORMAT,
    version: 1,
    generatedAt: now.toISOString(),
    subject,
    ...lists,
    certificate: await repo.certificate(tx, id),
    sessions: priv.sessions,
    signInCodes: priv.signInCodes,
    auditEvents: priv.auditEvents,
    auditAbout: priv.auditAbout,
    truncated,
  });
}

/**
 * FR-23 erasure request: anonymises a trainee for good (018 user_anonymize, one transaction,
 * audited `data.erase`). Unknown, foreign or already anonymised → 404 (a repeat is a no-op);
 * not a trainee → 409 ANONYMIZE_ROLE; confirmation not the email → 422 ANONYMIZE_CONFIRM.
 */
export async function anonymize(
  tx: TransactionSql,
  req: FastifyRequest,
  id: string,
  confirm: string,
): Promise<void> {
  const now = req.server.sessionDeps.now();
  const out = await repo.anonymize(tx, currentSession(req).id, now, clientKey(req.ip), id, confirm);
  if (out === 'not_found') throw new NotFoundError();
  if (out === 'not_trainee') throw new ConflictError(ANONYMIZE_ROLE);
  if (out === 'mismatch') throw new ConfirmMismatchError();
}
