import { reportFilterSchema, traineeQuerySchema } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { sendProblem } from '../../problem.ts';
import { currentSession, inTenant, requireRole } from '../auth/session.ts';
import * as service from './service.ts';

/**
 * FR-15 / FR-16, manager (own branches only) and bank_admin (the bank); trainee and platform_admin
 * → 403 (A-04: the platform admin sees no trainee's data).
 * GET /api/v1/reports/summary?branch&from&to — KPIs, level distributions, laggards.
 * GET /api/v1/reports/trainees?branch&from&to&q&sort&dir&page&page_size — one sorted page.
 * 422: a malformed or unknown parameter, a half, reversed or > 366-day period, a sort outside the
 * whitelist, page_size outside 10–100. 404: a branch the caller may not see (any bank).
 * Two queries per request after the session lookup (ARCHITECTURE hot path 3: ≤ 3).
 */
export function registerReports(app: FastifyInstance): void {
  const guard = { preHandler: requireRole('manager', 'bank_admin') };

  app.get('/api/v1/reports/summary', guard, async (req, reply) => {
    const f = reportFilterSchema.safeParse(req.query);
    if (!f.success) return sendProblem(reply, 422);
    const session = currentSession(req);
    return inTenant(req, (tx) => service.summary(tx, session, f.data));
  });

  app.get('/api/v1/reports/trainees', guard, async (req, reply) => {
    const q = traineeQuerySchema.safeParse(req.query);
    if (!q.success) return sendProblem(reply, 422);
    const session = currentSession(req);
    return inTenant(req, (tx) => service.trainees(tx, session, q.data));
  });
}
