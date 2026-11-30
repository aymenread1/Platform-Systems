import {
  SCENARIO_STALE,
  scenarioDetailSchema,
  scenarioListSchema,
  scenarioResultSchema,
  scenarioSubmitSchema,
  stepCheckSchema,
  stepResultSchema,
  uuidSchema,
} from '@beh/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sendProblem } from '../../problem.ts';
import { audit } from '../audit/service.ts';
import { currentSession, inTenant, NotFoundError, requireRole } from '../auth/session.ts';
import * as service from './service.ts';

/** A path parameter as a uuid; anything else is the same 404 as an unknown scenario. */
function idOf(req: FastifyRequest, name: 'id' | 'stepId'): string {
  const id = uuidSchema.safeParse((req.params as Record<string, unknown>)[name]);
  if (!id.success) throw new NotFoundError();
  return id.data;
}

/**
 * FR-11, trainee only:
 * GET  /api/v1/learn/scenarios — published scenarios by level with the trainee's last/best score.
 * GET  /api/v1/learn/scenarios/:id — steps and options without grades or feedback.
 * POST /api/v1/learn/scenarios/:id/steps/:stepId/check {version, optionId} — grade and Arabic
 *   feedback of that one option (immediate per-step feedback); nothing stored.
 * POST /api/v1/learn/scenarios/:id/attempts {idemKey, picks} — the whole run graded on the server
 *   and stored. 201 new · 200 replay of a known idemKey · 404 scenario not published · 422 bad run
 *   (option of another step, missing or duplicate step; nothing stored) · 409 SCENARIO_STALE.
 */
export function registerScenarios(app: FastifyInstance): void {
  const guard = { preHandler: requireRole('trainee') };

  app.get('/api/v1/learn/scenarios', guard, async (req) => {
    const { userId } = currentSession(req);
    return scenarioListSchema.parse(await inTenant(req, (tx) => service.list(tx, userId)));
  });

  app.get('/api/v1/learn/scenarios/:id', guard, async (req) => {
    const scenarioId = idOf(req, 'id');
    const { userId } = currentSession(req);
    const out = await inTenant(req, (tx) => service.detail(tx, userId, scenarioId));
    if (!out) throw new NotFoundError();
    return scenarioDetailSchema.parse(out);
  });

  app.post(
    '/api/v1/learn/scenarios/:id/steps/:stepId/check',
    { ...guard, bodyLimit: 1024 },
    async (req, reply) => {
      const scenarioId = idOf(req, 'id');
      const stepId = idOf(req, 'stepId');
      const body = stepCheckSchema.safeParse(req.body);
      if (!body.success) return sendProblem(reply, 422);
      const out = await inTenant(req, (tx) => service.check(tx, scenarioId, stepId, body.data));
      if (out === 'notFound') return sendProblem(reply, 404);
      if (out === 'invalid') return sendProblem(reply, 422);
      if (out === 'stale') return sendProblem(reply, 409, SCENARIO_STALE);
      return stepResultSchema.parse(out);
    },
  );

  app.post(
    '/api/v1/learn/scenarios/:id/attempts',
    { ...guard, bodyLimit: 8192 },
    async (req, reply) => {
      const scenarioId = idOf(req, 'id');
      const body = scenarioSubmitSchema.safeParse(req.body);
      if (!body.success) return sendProblem(reply, 422);
      const { userId, tenantId } = currentSession(req);
      const now = req.server.sessionDeps.now();
      const who = { userId, tenantId: tenantId as string };
      const out = await inTenant(req, async (tx) => {
        const r = await service.submit(tx, who, scenarioId, body.data, now);
        if (r.kind === 'created') {
          await audit(tx, req, {
            action: 'scenario.submit',
            target: `scenario_attempt:${r.result.id}`,
            meta: { scenarioId, points: r.result.points, percent: r.result.percent },
          });
        }
        return r;
      });
      if (out.kind === 'notFound') return sendProblem(reply, 404);
      if (out.kind === 'invalid') return sendProblem(reply, 422);
      if (out.kind === 'stale') return sendProblem(reply, 409, SCENARIO_STALE);
      const res = scenarioResultSchema.parse(out.result);
      return reply.code(out.kind === 'created' ? 201 : 200).send(res);
    },
  );
}
