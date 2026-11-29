import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { Sql } from 'postgres';
import { registerHealth } from './health.ts';
import { type AuthOptions, registerAuth } from './modules/auth/routes.ts';
import { sendProblem } from './problem.ts';

export interface AppOptions {
  sql: Sql;
  /** Directory of the built web app; when set, it is served with SPA fallback. */
  webRoot?: string;
  logger?: boolean | { level?: string; stream?: { write(line: string): void } };
  healthTimeoutMs?: number;
  /** Sign-in by email code (FR-01); the routes are only mounted when this is given. */
  auth?: AuthOptions;
  /** Which proxies may set X-Forwarded-For (see config.ts parseTrustProxy). Default: none. */
  trustProxy?: false | string[];
}

export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const options: FastifyServerOptions = {
    logger: opts.logger ?? false,
    trustProxy: opts.trustProxy ?? false,
  };
  const app = Fastify(options);

  app.setErrorHandler((err, req, reply) => {
    // Client errors raised by Fastify itself (malformed JSON, oversized body) stay 400.
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) return sendProblem(reply, 400);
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
  if (opts.auth) {
    const { hmacKey, mailer, now = () => new Date() } = opts.auth;
    registerAuth(app, { sql: opts.sql, hmacKey, mailer, now });
  }
  return app;
}
