import { healthResponseSchema } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import type { Sql } from 'postgres';
import { sendProblem } from './problem.ts';

class HealthTimeoutError extends Error {}

/**
 * T-25 (NFR-06): the health route is public and never shed, so its database probe is shared. At
 * most one `select 1` is in flight (concurrent hits wait on the same one, and a hung query is never
 * repeated: the race below does not cancel it), and a settled result is reused for `cacheMs`.
 * Each hit still gives up after its own `timeoutMs` and then reports the database down.
 */
class DbProbe {
  #pending: Promise<void> | null = null;
  #settled: { at: number; ok: Promise<void> } | null = null;
  readonly #sql: Sql;
  readonly #cacheMs: number;

  constructor(sql: Sql, cacheMs: number) {
    this.#sql = sql;
    this.#cacheMs = cacheMs;
  }

  /** The current probe: a cached result, the one in flight, or a new query. O(1). */
  check(): Promise<void> {
    const now = performance.now();
    const s = this.#settled;
    if (s && now - s.at < this.#cacheMs) return s.ok;
    if (this.#pending) return this.#pending;
    const run = Promise.resolve(this.#sql`select 1`).then(() => undefined);
    const settle = () => {
      this.#pending = null;
      this.#settled = { at: performance.now(), ok: run };
    };
    run.then(settle, settle);
    this.#pending = run;
    return run;
  }
}

async function withTimeout(probe: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new HealthTimeoutError('db check timed out')), timeoutMs);
  });
  try {
    await Promise.race([probe, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function registerHealth(
  app: FastifyInstance,
  sql: Sql,
  timeoutMs: number,
  cacheMs = 1000,
): void {
  const probe = new DbProbe(sql, cacheMs);
  app.get('/api/v1/health', async (req, reply) => {
    try {
      await withTimeout(probe.check(), timeoutMs);
    } catch (err) {
      req.log.error({ err }, 'health check failed');
      return sendProblem(reply, 503);
    }
    return healthResponseSchema.parse({ status: 'ok', db: 'up' });
  });
}
