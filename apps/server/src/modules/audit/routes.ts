import { auditListResponseSchema, auditQuerySchema } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import type { Sql } from 'postgres';
import { sendProblem } from '../../problem.ts';
import { currentSession, requireRole } from '../auth/session.ts';
import * as repo from './repo.ts';

/** GET /api/v1/platform/audit — platform_admin only (FR-22). */
export function registerAudit(app: FastifyInstance, deps: { sql: Sql }): void {
  app.get(
    '/api/v1/platform/audit',
    { preHandler: requireRole('platform_admin') },
    async (req, reply) => {
      const q = auditQuerySchema.safeParse(req.query);
      if (!q.success) return sendProblem(reply, 422);
      const { before, limit, tenant, action } = q.data;
      const rows = await repo.list(deps.sql, currentSession(req).id, req.server.sessionDeps.now(), {
        before: before ?? null,
        limit,
        tenant: tenant ?? null,
        action: action ?? null,
      });
      const items = rows.map((r) => ({
        id: r.id,
        tenantId: r.tenant_id,
        actorId: r.actor_id,
        action: r.action,
        target: r.target,
        ip: r.ip,
        at: r.at.toISOString(),
        meta: r.meta,
      }));
      const nextBefore = items.length === limit ? (items.at(-1)?.id ?? null) : null;
      return auditListResponseSchema.parse({ items, nextBefore });
    },
  );
}
