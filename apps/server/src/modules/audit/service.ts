import { type AuditEntry, auditEntrySchema } from '@beh/shared';
import type { FastifyRequest } from 'fastify';
import type { Sql, TransactionSql } from 'postgres';
import { clientKey } from '../auth/service.ts';
import { currentSession } from '../auth/session.ts';
import * as repo from './repo.ts';

/**
 * FR-22: appends one audit row for the signed-in actor of `req`, inside `db` so it commits or
 * rolls back with the action it records. Bank users: call it with the inTenant/withTenant
 * transaction. Platform admins: any connection or transaction (the row has no bank).
 * The entry is validated (fixed action list, ids-only target and meta); an invalid entry is a
 * programming error and throws before anything is written. IP comes from the request.
 */
export async function audit(
  db: Sql | TransactionSql,
  req: FastifyRequest,
  entry: AuditEntry,
): Promise<void> {
  const e = auditEntrySchema.parse(entry);
  const s = currentSession(req);
  const row = {
    actorId: s.userId,
    action: e.action,
    target: e.target ?? null,
    ip: clientKey(req.ip),
    meta: e.meta ?? {},
  };
  if (s.tenantId) await repo.insertBankRow(db, { ...row, tenantId: s.tenantId });
  else await repo.insertPlatformRow(db, s.id, { ...row, tenantId: null });
}
