import { healthResponseSchema } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import type { Sql } from 'postgres';
import { sendProblem } from './problem.ts';

class HealthTimeoutError extends Error {}

async function checkDb(sql: Sql, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new HealthTimeoutError('db check timed out')), timeoutMs);
  });
  try {
    await Promise.race([sql`select 1`, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function registerHealth(app: FastifyInstance, sql: Sql, timeoutMs: number): void {
  app.get('/api/v1/health', async (req, reply) => {
    try {
      await checkDb(sql, timeoutMs);
    } catch (err) {
      req.log.error({ err }, 'health check failed');
      return sendProblem(reply, 503);
    }
    return healthResponseSchema.parse({ status: 'ok', db: 'up' });
  });
}
