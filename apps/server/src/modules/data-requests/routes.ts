import { anonymizeSchema, uuidSchema } from '@beh/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sendProblem } from '../../problem.ts';
import { inTenant, NotFoundError, requireRole } from '../auth/session.ts';
import * as service from './service.ts';

function idOf(req: FastifyRequest): string {
  const id = uuidSchema.safeParse((req.params as { id?: unknown }).id);
  if (!id.success) throw new NotFoundError();
  return id.data;
}

/**
 * FR-23 (PDPL) data-subject requests, bank_admin of the session's bank only (another bank's id,
 * an unknown or an anonymised user → 404, one body; other roles and platform_admin → 403, A-04):
 * GET    /api/v1/admin/users/:id/data-export — a JSON attachment of everything held (any role of
 *        the bank), audited data.export.
 * DELETE /api/v1/admin/users/:id {confirm: <the trainee's email>} — 204 after anonymising a
 *        trainee for good, audited data.erase; 409 ANONYMIZE_ROLE for an admin or manager (disable
 *        them instead); 422 bad body or ANONYMIZE_CONFIRM. A repeat → 404 (nothing left to erase).
 */
export function registerDataRequests(app: FastifyInstance): void {
  const guard = { preHandler: requireRole('bank_admin'), bodyLimit: 4096 };

  app.get('/api/v1/admin/users/:id/data-export', guard, async (req, reply) => {
    const id = idOf(req);
    const doc = await inTenant(req, (tx) => service.exportUser(tx, req, id));
    return reply
      .header('content-type', 'application/json; charset=utf-8')
      .header('content-disposition', `attachment; filename="data-export-${id}.json"`)
      .header('cache-control', 'no-store')
      .send(JSON.stringify(doc, null, 2));
  });

  app.delete('/api/v1/admin/users/:id', guard, async (req, reply) => {
    const id = idOf(req);
    const body = anonymizeSchema.safeParse(req.body);
    if (!body.success) return sendProblem(reply, 422);
    try {
      await inTenant(req, (tx) => service.anonymize(tx, req, id, body.data.confirm));
    } catch (err) {
      if (err instanceof service.ConfirmMismatchError) return sendProblem(reply, 422, err.type);
      throw err;
    }
    return reply.code(204).send();
  });
}
