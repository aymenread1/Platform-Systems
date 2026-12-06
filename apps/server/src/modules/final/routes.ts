import {
  FINAL_CERTIFIED,
  FINAL_EXPIRED,
  FINAL_NO_ATTEMPTS,
  FINAL_NOT_ELIGIBLE,
  FINAL_UNAVAILABLE,
  FINAL_WAIT,
  type FinalSubmit,
  finalAttemptSchema,
  finalResultSchema,
  finalSubmitSchema,
  finalViewSchema,
  uuidSchema,
} from '@beh/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { TransactionSql } from 'postgres';
import { sendProblem } from '../../problem.ts';
import { audit } from '../audit/service.ts';
import { currentSession, inTenant, NotFoundError, requireRole } from '../auth/session.ts';
import type { CertKeys } from '../certificates/token.ts';
import * as service from './service.ts';
import { type SubmitOutcome, submit } from './submit.ts';

const REFUSAL = {
  certified: FINAL_CERTIFIED,
  units: FINAL_NOT_ELIGIBLE,
  attempts: FINAL_NO_ATTEMPTS,
} as const;

function who(req: FastifyRequest): service.Who {
  const { userId, tenantId } = currentSession(req);
  return { userId, tenantId: tenantId as string };
}

/** Grades in the caller's transaction and audits final.submit (and certificate.issue) with it. */
async function submitAudited(
  tx: TransactionSql,
  req: FastifyRequest,
  a: { id: string; body: FinalSubmit; now: Date; keys: CertKeys },
): Promise<SubmitOutcome> {
  const r = await submit(tx, who(req), a.id, a.body, a.now, a.keys);
  if (r.kind !== 'created') return r;
  const { score, level, passed } = r.result;
  const target = `final_attempt:${r.result.id}`;
  await audit(tx, req, { action: 'final.submit', target, meta: { score, level, passed } });
  if (r.issued) {
    await audit(tx, req, {
      action: 'certificate.issue',
      target: `certificate:${r.issued.id}`,
      meta: { serial: r.issued.serial, attemptId: r.result.id },
    });
  }
  return r;
}

/**
 * FR-18 / FR-19, trainee only:
 * GET  /api/v1/learn/final — status (units, attempts, wait), the open attempt, the latest result.
 * POST /api/v1/learn/final/start — 201 a new attempt (20 questions, deadline) · 200 the open one ·
 *   409 FINAL_CERTIFIED / FINAL_NOT_ELIGIBLE (< 7 units) / FINAL_NO_ATTEMPTS (3 used) ·
 *   429 FINAL_WAIT with Retry-After (24 h) · 503 FINAL_UNAVAILABLE (< 20 published questions).
 * POST /api/v1/learn/final/:attemptId/submit {answers} — 201 graded (score, level, certificate
 *   serial if issued) · 200 replay of a submitted attempt · 404 unknown or another's attempt ·
 *   409 FINAL_EXPIRED (after deadline + 60 s) · 422 bad sheet.
 */
export function registerFinal(app: FastifyInstance, keys: CertKeys): void {
  const guard = { preHandler: requireRole('trainee') };

  app.get('/api/v1/learn/final', guard, async (req) => {
    const now = req.server.sessionDeps.now();
    const { userId } = currentSession(req);
    return finalViewSchema.parse(await inTenant(req, (tx) => service.view(tx, userId, now)));
  });

  app.post('/api/v1/learn/final/start', { ...guard, bodyLimit: 1024 }, async (req, reply) => {
    const now = req.server.sessionDeps.now();
    const out = await inTenant(req, async (tx) => {
      const r = await service.start(tx, who(req), now);
      if (r.kind === 'created') {
        await audit(tx, req, { action: 'final.start', target: `final_attempt:${r.attempt.id}` });
      }
      return r;
    });
    if (out.kind === 'refused') return sendProblem(reply, 409, REFUSAL[out.reason]);
    if (out.kind === 'unavailable') return sendProblem(reply, 503, FINAL_UNAVAILABLE);
    if (out.kind === 'wait') {
      const seconds = Math.ceil((out.until.getTime() - now.getTime()) / 1000);
      reply.header('retry-after', String(seconds));
      return sendProblem(reply, 429, FINAL_WAIT);
    }
    const res = finalAttemptSchema.parse(out.attempt);
    return reply.code(out.kind === 'created' ? 201 : 200).send(res);
  });
  registerFinalSubmit(app, keys);
}

/** POST /api/v1/learn/final/:attemptId/submit (see registerFinal). */
function registerFinalSubmit(app: FastifyInstance, keys: CertKeys): void {
  const guard = { preHandler: requireRole('trainee') };
  app.post(
    '/api/v1/learn/final/:attemptId/submit',
    { ...guard, bodyLimit: 8192 },
    async (req, reply) => {
      const id = uuidSchema.safeParse((req.params as { attemptId?: unknown }).attemptId);
      if (!id.success) throw new NotFoundError();
      const body = finalSubmitSchema.safeParse(req.body);
      if (!body.success) return sendProblem(reply, 422);
      const now = req.server.sessionDeps.now();
      const out = await inTenant(req, (tx) =>
        submitAudited(tx, req, { id: id.data, body: body.data, now, keys }),
      );
      if (out.kind === 'created' || out.kind === 'replayed') {
        const res = finalResultSchema.parse(out.result);
        return reply.code(out.kind === 'created' ? 201 : 200).send(res);
      }
      if (out.kind === 'notFound') return sendProblem(reply, 404);
      if (out.kind === 'invalid') return sendProblem(reply, 422);
      return sendProblem(reply, 409, FINAL_EXPIRED);
    },
  );
}
