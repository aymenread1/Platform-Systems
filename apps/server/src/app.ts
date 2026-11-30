import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { Sql } from 'postgres';
import { conflictType } from './db/conflict.ts';
import { registerHealth } from './health.ts';
import { registerAudit } from './modules/audit/routes.ts';
import { type AuthOptions, registerAuth } from './modules/auth/routes.ts';
import { NotFoundError, registerSessions } from './modules/auth/session.ts';
import { registerBranches } from './modules/branches/routes.ts';
import { registerCertificates } from './modules/certificates/routes.ts';
import { registerFinal } from './modules/final/routes.ts';
import { registerHome } from './modules/home/routes.ts';
import { registerImports } from './modules/imports/routes.ts';
import { registerPhrases } from './modules/phrases/routes.ts';
import { PhraseIndex } from './modules/phrases/service.ts';
import { registerPlacement } from './modules/placement/routes.ts';
import { registerPrivacy } from './modules/privacy/routes.ts';
import { registerReports } from './modules/reports/routes.ts';
import { registerScenarios } from './modules/scenarios/routes.ts';
import { registerTenants } from './modules/tenants/routes.ts';
import { registerUnits } from './modules/units/routes.ts';
import { registerUsers } from './modules/users/routes.ts';
import { registerVocab } from './modules/vocab/routes.ts';
import { sendProblem } from './problem.ts';
import { isApi, registerSecurity } from './security.ts';

export interface AppOptions {
  sql: Sql;
  /** Directory of the built web app; when set, it is served with SPA fallback. */
  webRoot?: string;
  logger?: boolean | { level?: string; stream?: { write(line: string): void } };
  healthTimeoutMs?: number;
  /** Sign-in by email code (FR-01) and sessions (FR-02); only mounted when this is given. */
  auth?: AuthOptions;
  /** Which proxies may set X-Forwarded-For (see config.ts parseTrustProxy). Default: none. */
  trustProxy?: false | string[];
  /** Origins allowed to make state-changing API calls (config.ts parseOrigins). Default: none. */
  allowedOrigins?: string[];
  /** Send Strict-Transport-Security (production, behind TLS). */
  hsts?: boolean;
}

export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const options: FastifyServerOptions = {
    logger: opts.logger ?? false,
    trustProxy: opts.trustProxy ?? false,
  };
  const app = Fastify(options);

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof NotFoundError) return sendProblem(reply, 404);
    // A refused admin write (FR-04/05/06): the rule broken, never the conflicting row.
    const conflict = conflictType(err);
    if (conflict) return sendProblem(reply, 409, conflict);
    // Client errors raised by Fastify itself (malformed JSON, oversized body) stay 400.
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) return sendProblem(reply, 400);
    req.log.error({ err }, 'unhandled error');
    return sendProblem(reply, 500);
  });
  registerSecurity(app, { allowedOrigins: opts.allowedOrigins ?? [], hsts: opts.hsts ?? false });

  if (opts.webRoot) {
    await app.register(fastifyStatic, { root: opts.webRoot });
  }
  const webRoot = opts.webRoot;
  app.setNotFoundHandler((req, reply) => {
    if (webRoot && req.method === 'GET' && !isApi(req.url)) {
      return reply.sendFile('index.html');
    }
    return sendProblem(reply, 404);
  });

  registerHealth(app, opts.sql, opts.healthTimeoutMs ?? 2000);
  if (opts.auth) {
    const { hmacKey, mailer, now = () => new Date() } = opts.auth;
    registerSessions(app, { sql: opts.sql, now });
    registerAuth(app, { sql: opts.sql, hmacKey, mailer, now });
    registerPrivacy(app, { sql: opts.sql });
    registerAudit(app, { sql: opts.sql });
    registerTenants(app, { sql: opts.sql });
    registerBranches(app);
    registerUsers(app);
    await registerImports(app);
    registerPlacement(app);
    registerUnits(app);
    registerVocab(app);
    registerScenarios(app);
    const phrases = new PhraseIndex();
    registerPhrases(app, phrases);
    registerHome(app, phrases);
    registerReports(app);
    registerFinal(app, hmacKey);
    registerCertificates(app, hmacKey);
  }
  return app;
}
