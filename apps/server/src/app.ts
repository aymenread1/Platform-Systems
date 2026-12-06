import { CERTIFICATE_KEY_RETIRED, PDF_BUSY } from '@beh/shared';
import fastifyStatic from '@fastify/static';
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import type { Sql } from 'postgres';
import { conflictType } from './db/conflict.ts';
import { registerHealth } from './health.ts';
import { safeErr, serializeReq } from './log.ts';
import { registerAudit } from './modules/audit/routes.ts';
import { type AuthOptions, registerAuth } from './modules/auth/routes.ts';
import { NotFoundError, registerSessions } from './modules/auth/session.ts';
import { registerBranches } from './modules/branches/routes.ts';
import { registerCertificates } from './modules/certificates/routes.ts';
import { CertificateKeyRetiredError, type CertKeys } from './modules/certificates/token.ts';
import { registerContent } from './modules/content/routes.ts';
import { registerDataRequests } from './modules/data-requests/routes.ts';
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
import { OverloadGuard, type OverloadOptions, registerOverload } from './overload.ts';
import { launchChromium } from './pdf/chromium.ts';
import { PdfRenderer, PdfUnavailableError } from './pdf/renderer.ts';
import { sendProblem } from './problem.ts';
import { Limiters, type RateLimits } from './rate-limit.ts';
import { IMMUTABLE, isApi, isFilePath, isHashedAsset, registerSecurity } from './security.ts';

export interface AppOptions {
  sql: Sql;
  /** Directory of the built web app; when set, it is served with SPA fallback. */
  webRoot?: string;
  logger?: boolean | { level?: string; stream?: { write(line: string): void } };
  healthTimeoutMs?: number;
  /** How long a health probe's result is reused (T-25, NFR-06). Default 1,000 ms. */
  healthCacheMs?: number;
  /** Sign-in by email code (FR-01) and sessions (FR-02); only mounted when this is given. */
  auth?: AuthOptions & {
    /** CERT_VERIFY_KEY (and _PREVIOUS): the certificate verify-token keys (FR-19). */
    certKeys: CertKeys;
  };
  /** Which proxies may set X-Forwarded-For (see config.ts parseTrustProxy). Default: none. */
  trustProxy?: false | string[];
  /** Origins allowed to make state-changing API calls (config.ts parseOrigins). Default: none. */
  allowedOrigins?: string[];
  /** Send Strict-Transport-Security (production, behind TLS). */
  hsts?: boolean;
  /** PDF renderer (ADR-0004); default: lazily launched Chromium at `chromiumPath`, closed with the app. */
  pdf?: PdfRenderer;
  /** PDF_CHROMIUM_PATH: the Chromium binary; unset → the one Playwright installed. */
  chromiumPath?: string;
  /** PUBLIC_BASE_URL: origin of the public verify links printed on certificates (QR). */
  publicBaseUrl?: string;
  /** T-25 request limits (ADR-0007); a test may raise or lower any of them. Default RATE_LIMITS. */
  rateLimits?: Partial<RateLimits>;
  /** T-25 / NFR-06 load shedding (overload.ts). Default OVERLOAD. */
  overload?: Partial<OverloadOptions>;
  /** Clock of the limiters and the load shedder (ms). Default: monotonic (performance.now). */
  limitClock?: () => number;
}

/** The single error handler: known failures map to their problem type, the rest to 500. */
function handleError(err: Error, req: FastifyRequest, reply: FastifyReply) {
  if (err instanceof NotFoundError) return sendProblem(reply, 404);
  // FR-19: no configured key re-derives this certificate's link (it predates both keys).
  if (err instanceof CertificateKeyRetiredError) {
    return sendProblem(reply, 409, CERTIFICATE_KEY_RETIRED);
  }
  // ADR-0004: the PDF queue is full, the render timed out or the app is closing.
  if (err instanceof PdfUnavailableError) {
    return sendProblem(reply.header('retry-after', String(err.retryAfterS)), 503, PDF_BUSY);
  }
  // A deadlock or serialization failure between concurrent writers: safe to retry at once.
  const code = (err as { code?: unknown }).code;
  // T-25: so is a statement cancelled by statement_timeout (57014) under load: it rolled back.
  if (code === '40P01' || code === '40001' || code === '57014') {
    return sendProblem(reply.header('retry-after', '1'), 503);
  }
  // A refused admin write (FR-04/05/06): the rule broken, never the conflicting row.
  const conflict = conflictType(err);
  if (conflict) return sendProblem(reply, 409, conflict);
  // Client errors raised by Fastify itself (malformed JSON, oversized body) stay 400.
  const status = (err as { statusCode?: number }).statusCode;
  if (status && status >= 400 && status < 500) return sendProblem(reply, 400);
  req.log.error({ err }, 'unhandled error'); // safe fields only: the err serializer (log.ts)
  return sendProblem(reply, 500);
}

/** The built web app with SPA fallback, and the 404 problem for everything else. */
async function registerWeb(app: FastifyInstance, webRoot: string | undefined): Promise<void> {
  if (webRoot) {
    // NFR-11: the .br/.gz copies written at build time (scripts/precompress.ts) by Accept-Encoding,
    // with Vary. Hashed assets are cached for a year; everything else gets security.ts's no-store.
    await app.register(fastifyStatic, {
      root: webRoot,
      preCompressed: true,
      cacheControl: false,
      setHeaders: (res, file) => {
        if (isHashedAsset(file)) res.header('cache-control', IMMUTABLE);
      },
    });
  }
  app.setNotFoundHandler((req, reply) => {
    if (webRoot && req.method === 'GET' && !isApi(req.url) && !isFilePath(req.url)) {
      // Not returned: the reply is a thenable, and awaiting it again stacks 'close' listeners on
      // the response (gate D-30, MaxListenersExceededWarning). sendFile sends it by itself.
      reply.sendFile('index.html');
      return;
    }
    return sendProblem(reply, 404);
  });
}

/** Every module behind sign-in (FR-01 onward). */
async function registerModules(
  app: FastifyInstance,
  opts: AppOptions,
  auth: NonNullable<AppOptions['auth']>,
) {
  const { hmacKey, mailer, certKeys, now = () => new Date() } = auth;
  const limits = new Limiters(opts.rateLimits, opts.limitClock);
  registerSessions(app, { sql: opts.sql, now, limits });
  registerAuth(app, { sql: opts.sql, hmacKey, mailer, now });
  registerPrivacy(app, { sql: opts.sql });
  registerAudit(app, { sql: opts.sql });
  registerTenants(app, { sql: opts.sql });
  registerContent(app);
  registerBranches(app);
  registerUsers(app);
  registerDataRequests(app);
  await registerImports(app);
  registerPlacement(app);
  registerUnits(app);
  registerVocab(app);
  registerScenarios(app);
  const phrases = new PhraseIndex();
  registerPhrases(app, phrases);
  registerHome(app, phrases);
  const pdf = opts.pdf ?? new PdfRenderer(() => launchChromium(opts.chromiumPath));
  app.addHook('onClose', () => pdf.close());
  registerReports(app, pdf);
  registerFinal(app, certKeys);
  const publicBaseUrl = opts.publicBaseUrl ?? 'http://localhost:3000';
  registerCertificates(app, { keys: certKeys, pdf, publicBaseUrl });
}

export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const log = opts.logger ?? false;
  const options: FastifyServerOptions = {
    // Request lines show the path only (no query, no verify token), and any logged `err` only its
    // safe fields (gate D-32): see log.ts.
    logger: log && {
      ...(log === true ? {} : log),
      serializers: { req: serializeReq, err: safeErr },
    },
    trustProxy: opts.trustProxy ?? false,
  };
  const app = Fastify(options);
  // First hook of all: a saturated instance refuses before any other work (NFR-06).
  registerOverload(app, new OverloadGuard(opts.overload, opts.limitClock));

  app.setErrorHandler(handleError);
  registerSecurity(app, { allowedOrigins: opts.allowedOrigins ?? [], hsts: opts.hsts ?? false });
  await registerWeb(app, opts.webRoot);

  registerHealth(app, opts.sql, opts.healthTimeoutMs ?? 2000, opts.healthCacheMs);
  if (opts.auth) await registerModules(app, opts, opts.auth);
  return app;
}
