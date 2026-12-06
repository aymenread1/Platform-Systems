import { type AuditEntry, auditEntrySchema } from '@beh/shared';
import type { FastifyRequest } from 'fastify';
import type { Sql, TransactionSql } from 'postgres';
import { clientKey } from '../auth/service.ts';
import { currentSession } from '../auth/session.ts';
import * as repo from './repo.ts';

/**
 * FR-22: appends one audit row for the signed-in actor of `req`, inside `db` (pass the action's
 * transaction so the row commits or rolls back with it). The database takes actor and bank from
 * the session, so neither can be forged. The entry is validated (fixed action list, ids-only
 * target and meta); an invalid entry is a programming error and throws before anything is
 * written. auth.* and privacy.* are written only by the database functions and are refused.
 */
export async function audit(
  db: Sql | TransactionSql,
  req: FastifyRequest,
  entry: AuditEntry,
): Promise<void> {
  const e = auditEntrySchema.parse(entry);
  const s = currentSession(req);
  const row = {
    action: e.action,
    target: e.target ?? null,
    ip: clientKey(req.ip),
    meta: e.meta ?? {},
  };
  const now = req.server.sessionDeps.now();
  if (s.tenantId) await repo.insertBankRow(db, s.id, now, row);
  else await repo.insertPlatformRow(db, s.id, now, row);
}
