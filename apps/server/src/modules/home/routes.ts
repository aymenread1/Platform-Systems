import { homeSchema } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { currentSession, inTenant, requireRole } from '../auth/session.ts';
import type { PhraseIndex } from '../phrases/service.ts';
import * as service from './service.ts';

/**
 * FR-14, trainee only:
 * GET /api/v1/learn/home — the level of the first placement attempt (null before one), units
 *   completed and the percentage, the suggested next step and the phrase of the day. Only the
 *   session user's own data in the session's bank.
 */
export function registerHome(app: FastifyInstance, index: PhraseIndex): void {
  app.get('/api/v1/learn/home', { preHandler: requireRole('trainee') }, async (req) => {
    const { userId } = currentSession(req);
    const now = req.server.sessionDeps.now();
    return homeSchema.parse(await inTenant(req, (tx) => service.home(tx, userId, now, index)));
  });
}
