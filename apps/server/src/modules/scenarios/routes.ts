import {
  SCENARIO_PICK_FROZEN,
  SCENARIO_RUN_CLOSED,
  SCENARIO_STALE,
  scenarioDetailSchema,
  scenarioListSchema,
  scenarioResultSchema,
  scenarioRunSchema,
  scenarioSubmitSchema,
  stepCheckSchema,
  stepResultSchema,
  uuidSchema,
} from '@beh/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sendProblem } from '../../problem.ts';
import { audit } from '../audit/service.ts';
import { currentSession, inTenant, NotFoundError, requireRole } from '../auth/session.ts';
import * as runs from './runs.ts';
import * as service from './service.ts';

/** A path parameter as a uuid; anything else is the same 404 as an unknown scenario. */
function idOf(req: FastifyRequest, name: 'id' | 'runId' | 'stepId'): string {
  const id = uuidSchema.safeParse((req.params as Record<string, unknown>)[name]);
  if (!id.success) throw new NotFoundError();
  return id.data;
}

function who(req: FastifyRequest): runs.Who {
  const { userId, tenantId } = currentSession(req);
  return { userId, tenantId: tenantId as string };
}

type Refusal = 'notFound' | 'invalid' | 'closed' | 'frozen' | 'stale';

function refuse(reply: FastifyReply, r: Refusal): FastifyReply {
  if (r === 'notFound') return sendProblem(reply, 404);
  if (r === 'invalid') return sendProblem(reply, 422);
  if (r === 'closed') return sendProblem(reply, 409, SCENARIO_RUN_CLOSED);
  if (r === 'frozen') return sendProblem(reply, 409, SCENARIO_PICK_FROZEN);
  return sendProblem(reply, 409, SCENARIO_STALE);
}

/**
 * FR-11, trainee only:
 * GET  /api/v1/learn/scenarios — published scenarios by level with the trainee's last/best score.
 * GET  /api/v1/learn/scenarios/:id — steps and options without grades or feedback.
 * POST /api/v1/learn/scenarios/:id/runs — 201 a new open run bound to the step versions (the
 *   trainee's previous open run of the scenario is abandoned).
 * POST …/runs/:runId/steps/:stepId/check {optionId} — freezes the step's pick, then returns its
 *   grade and Arabic feedback. Same option again → the frozen result · another option → 409.
 * POST /api/v1/learn/scenarios/:id/attempts {idemKey, runId} — grades the run's frozen picks.
 *   201 new · 200 replay of a known idemKey · 404 unknown scenario or run · 422 a step unchecked ·
 *   409 run closed or step version gone.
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
    '/api/v1/learn/scenarios/:id/runs',
    { ...guard, bodyLimit: 1024 },
    async (req, reply) => {
      const scenarioId = idOf(req, 'id');
      const now = req.server.sessionDeps.now();
      const out = await inTenant(req, (tx) => runs.start(tx, who(req), scenarioId, now));
      if (out === 'notFound') return sendProblem(reply, 404);
      return reply.code(201).send(scenarioRunSchema.parse(out));
    },
  );
  registerRunWrites(app);
}

/** The step check and the run submit of a scenario run (see registerScenarios). */
function registerRunWrites(app: FastifyInstance): void {
  const guard = { preHandler: requireRole('trainee') };

  app.post(
    '/api/v1/learn/scenarios/:id/runs/:runId/steps/:stepId/check',
    { ...guard, bodyLimit: 1024 },
    async (req, reply) => {
      const ids = {
        scenarioId: idOf(req, 'id'),
        runId: idOf(req, 'runId'),
        stepId: idOf(req, 'stepId'),
      };
      const body = stepCheckSchema.safeParse(req.body);
      if (!body.success) return sendProblem(reply, 422);
      const now = req.server.sessionDeps.now();
      const out = await inTenant(req, (tx) =>
        runs.check(tx, who(req), ids, body.data.optionId, now),
      );
      if (typeof out === 'string') return refuse(reply, out);
      return stepResultSchema.parse(out);
    },
  );

  app.post(
    '/api/v1/learn/scenarios/:id/attempts',
    { ...guard, bodyLimit: 1024 },
    async (req, reply) => {
      const scenarioId = idOf(req, 'id');
      const body = scenarioSubmitSchema.safeParse(req.body);
      if (!body.success) return sendProblem(reply, 422);
      const now = req.server.sessionDeps.now();
      const out = await inTenant(req, async (tx) => {
        const r = await runs.submit(tx, who(req), scenarioId, body.data, now);
        if (r.kind === 'created') {
          await audit(tx, req, {
            action: 'scenario.submit',
            target: `scenario_attempt:${r.result.id}`,
            meta: { scenarioId, points: r.result.points, percent: r.result.percent },
          });
        }
        return r;
      });
      if (out.kind !== 'created' && out.kind !== 'replayed') return refuse(reply, out.kind);
      const res = scenarioResultSchema.parse(out.result);
      return reply.code(out.kind === 'created' ? 201 : 200).send(res);
    },
  );
}
