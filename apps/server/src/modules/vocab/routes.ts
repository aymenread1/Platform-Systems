import { uuidSchema, vocabRateResultSchema, vocabRateSchema, vocabViewSchema } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { sendProblem } from '../../problem.ts';
import { currentSession, inTenant, NotFoundError, requireRole } from '../auth/session.ts';
import * as service from './service.ts';

/**
 * FR-10, trainee only:
 * GET /api/v1/learn/vocab — every published term with the trainee's box and the next card.
 * PUT /api/v1/learn/vocab/:termId {known} — «أعرفها» → min(box + 1, 3), «لا أعرفها» → 0; 200 with
 *   the new box and the next card · 404 malformed, unknown or draft term · 422 bad body.
 */
export function registerVocab(app: FastifyInstance): void {
  const guard = { preHandler: requireRole('trainee') };

  app.get('/api/v1/learn/vocab', guard, async (req) => {
    const { userId } = currentSession(req);
    return vocabViewSchema.parse(await inTenant(req, (tx) => service.view(tx, userId)));
  });

  app.put('/api/v1/learn/vocab/:termId', { ...guard, bodyLimit: 1024 }, async (req, reply) => {
    const termId = uuidSchema.safeParse((req.params as { termId?: unknown }).termId);
    if (!termId.success) throw new NotFoundError();
    const body = vocabRateSchema.safeParse(req.body);
    if (!body.success) return sendProblem(reply, 422);
    const { userId, tenantId } = currentSession(req);
    const at = req.server.sessionDeps.now();
    const who = { userId, tenantId: tenantId as string };
    const out = await inTenant(req, (tx) =>
      service.rate(tx, who, termId.data, body.data.known, at),
    );
    if (!out) throw new NotFoundError();
    return vocabRateResultSchema.parse(out);
  });
}
