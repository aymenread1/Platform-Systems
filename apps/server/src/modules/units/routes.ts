import {
  QUIZ_STALE,
  quizResultSchema,
  quizSubmitSchema,
  unitDetailSchema,
  unitListSchema,
  uuidSchema,
} from '@beh/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sendProblem } from '../../problem.ts';
import { audit } from '../audit/service.ts';
import { currentSession, inTenant, NotFoundError, requireRole } from '../auth/session.ts';
import * as service from './service.ts';

/** The :id of the route as a uuid; anything else is the same 404 as an unknown unit. */
function unitIdOf(req: FastifyRequest): string {
  const id = uuidSchema.safeParse((req.params as { id?: unknown }).id);
  if (!id.success) throw new NotFoundError();
  return id.data;
}

/**
 * FR-09, trainee only:
 * GET  /api/v1/learn/units — published units with the trainee's completion and best/last score.
 * GET  /api/v1/learn/units/:id — one unit: objectives, phrases, quiz without answers. 404 when the
 *   id is malformed, unknown or not published.
 * POST /api/v1/learn/units/:id/quiz-attempts {idemKey, answers} — graded and stored on the server.
 *   201 new attempt with corrections · 200 replay of a known idemKey · 404 unit not published ·
 *   422 bad sheet (nothing stored) · 409 a question changed since loading (QUIZ_STALE).
 */
export function registerUnits(app: FastifyInstance): void {
  const guard = { preHandler: requireRole('trainee') };

  app.get('/api/v1/learn/units', guard, async (req) => {
    const { userId } = currentSession(req);
    return unitListSchema.parse(await inTenant(req, (tx) => service.list(tx, userId)));
  });

  app.get('/api/v1/learn/units/:id', guard, async (req) => {
    const unitId = unitIdOf(req);
    const { userId } = currentSession(req);
    const unit = await inTenant(req, (tx) => service.detail(tx, userId, unitId));
    if (!unit) throw new NotFoundError();
    return unitDetailSchema.parse(unit);
  });

  app.post(
    '/api/v1/learn/units/:id/quiz-attempts',
    { ...guard, bodyLimit: 8192 },
    async (req, reply) => {
      const unitId = unitIdOf(req);
      const body = quizSubmitSchema.safeParse(req.body);
      if (!body.success) return sendProblem(reply, 422);
      const { userId, tenantId } = currentSession(req);
      const now = req.server.sessionDeps.now();
      const who = { userId, tenantId: tenantId as string };
      const out = await inTenant(req, async (tx) => {
        const r = await service.submit(tx, who, unitId, body.data, now);
        if (r.kind === 'created') {
          await audit(tx, req, {
            action: 'quiz.submit',
            target: `quiz_attempt:${r.result.id}`,
            meta: {
              unitId,
              right: r.result.right,
              total: r.result.total,
              completedNow: r.newlyCompleted,
            },
          });
        }
        return r;
      });
      if (out.kind === 'notFound') return sendProblem(reply, 404);
      if (out.kind === 'invalid') return sendProblem(reply, 422);
      if (out.kind === 'stale') return sendProblem(reply, 409, QUIZ_STALE);
      const res = quizResultSchema.parse(out.result);
      return reply.code(out.kind === 'created' ? 201 : 200).send(res);
    },
  );
}
