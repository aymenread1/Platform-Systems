import { privacyAckSchema } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import type { Sql } from 'postgres';
import { sendProblem } from '../../problem.ts';
import { clientKey } from '../auth/service.ts';
import { currentSession, requireSession } from '../auth/session.ts';
import * as repo from './repo.ts';

/** POST /api/v1/me/privacy-ack {version} — idempotent; any version but the current one → 422. */
export function registerPrivacy(app: FastifyInstance, deps: { sql: Sql }): void {
  app.post(
    '/api/v1/me/privacy-ack',
    { preHandler: requireSession, config: { privacyExempt: true } },
    async (req, reply) => {
      const body = privacyAckSchema.safeParse(req.body);
      if (!body.success) return sendProblem(reply, 422);
      const done = await repo.ack(
        deps.sql,
        currentSession(req).id,
        body.data.version,
        clientKey(req.ip),
        req.server.sessionDeps.now(),
      );
      if (done === null) return sendProblem(reply, 401);
      return reply.code(204).send();
    },
  );
}
