import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Sql } from 'postgres';
import { registerHealth } from './health.ts';
import { sendProblem } from './problem.ts';

export interface AppOptions {
  sql: Sql;
  /** Directory of the built web app; when set, it is served with SPA fallback. */
  webRoot?: string;
  logger?: boolean;
  healthTimeoutMs?: number;
}

export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false });

  app.setErrorHandler((err, req, reply) => {
    req.log.error({ err }, 'unhandled error');
    return sendProblem(reply, 500);
  });

  if (opts.webRoot) {
    await app.register(fastifyStatic, { root: opts.webRoot });
  }
  const webRoot = opts.webRoot;
  app.setNotFoundHandler((req, reply) => {
    const isApi = req.url === '/api' || req.url.startsWith('/api/');
    if (webRoot && req.method === 'GET' && !isApi) {
      return reply.sendFile('index.html');
    }
    return sendProblem(reply, 404);
  });

  registerHealth(app, opts.sql, opts.healthTimeoutMs ?? 2000);
  return app;
}
