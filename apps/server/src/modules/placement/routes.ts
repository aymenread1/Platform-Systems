import {
  PLACEMENT_RETAKE_WAIT,
  PLACEMENT_STALE,
  placementSubmitResponseSchema,
  placementSubmitSchema,
  placementViewSchema,
} from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { sendProblem } from '../../problem.ts';
import { audit } from '../audit/service.ts';
import { currentSession, inTenant, requireRole } from '../auth/session.ts';
import * as service from './service.ts';

/**
 * FR-08, trainee only:
 * GET  /api/v1/learn/placement — the published questions without answers, and the own status.
 * POST /api/v1/learn/placement/attempts {idemKey, answers} — graded and stored on the server.
 *   201 new attempt · 200 replay of a known idemKey (the stored attempt, unchanged) ·
 *   422 bad sheet (nothing stored) · 409 a question changed since loading (PLACEMENT_STALE) ·
 *   429 A-02 retake window, with Retry-After in seconds (PLACEMENT_RETAKE_WAIT).
 */
export function registerPlacement(app: FastifyInstance): void {
  app.get('/api/v1/learn/placement', { preHandler: requireRole('trainee') }, async (req) => {
    const { userId } = currentSession(req);
    const now = req.server.sessionDeps.now();
    return placementViewSchema.parse(await inTenant(req, (tx) => service.view(tx, userId, now)));
  });

  app.post(
    '/api/v1/learn/placement/attempts',
    { preHandler: requireRole('trainee'), bodyLimit: 16_384 },
    async (req, reply) => {
      const body = placementSubmitSchema.safeParse(req.body);
      if (!body.success) return sendProblem(reply, 422);
      const { userId, tenantId } = currentSession(req);
      const now = req.server.sessionDeps.now();
      const out = await inTenant(req, async (tx) => {
        const r = await service.submit(
          tx,
          { userId, tenantId: tenantId as string },
          body.data,
          now,
        );
        if (r.kind === 'created') {
          await audit(tx, req, {
            action: 'placement.submit',
            target: `placement_attempt:${r.result.id}`,
            meta: { score: r.result.score, level: r.result.level, official: r.official },
          });
        }
        return r;
      });
      if (out.kind === 'invalid') return sendProblem(reply, 422);
      if (out.kind === 'stale') return sendProblem(reply, 409, PLACEMENT_STALE);
      if (out.kind === 'wait') {
        const seconds = Math.ceil((out.until.getTime() - now.getTime()) / 1000);
        reply.header('retry-after', String(seconds));
        return sendProblem(reply, 429, PLACEMENT_RETAKE_WAIT);
      }
      const res = placementSubmitResponseSchema.parse({ ...out.result, official: out.official });
      return reply.code(out.kind === 'created' ? 201 : 200).send(res);
    },
  );
}
