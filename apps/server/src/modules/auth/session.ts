import { createHash } from 'node:crypto';
import {
  PRIVACY_ACK_REQUIRED,
  PRIVACY_VERSION,
  type Role,
  roleSchema,
  sessionTokenSchema,
  uuidSchema,
} from '@beh/shared';
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  preHandlerAsyncHookHandler,
} from 'fastify';
import type { Sql, TransactionSql } from 'postgres';
import { withTenant } from '../../db/tenant.ts';
import { sendProblem } from '../../problem.ts';
import type { Limiters, RouteRule } from '../../rate-limit.ts';
import { afterAuth, beforeLookup, lookupDone, tooMany } from './limits.ts';
import * as repo from './repo.ts';

export interface Session {
  id: Buffer;
  userId: string;
  tenantId: string | null;
  role: Role;
  branchId: string | null;
  /** FR-23: the current privacy notice version has been acknowledged. */
  privacyAcked: boolean;
}

export interface SessionDeps {
  sql: Sql;
  now: () => Date;
  /** T-25 request limits (ADR-0007). */
  limits: Limiters;
}

declare module 'fastify' {
  interface FastifyRequest {
    session: Session | null;
  }
  interface FastifyInstance {
    sessionDeps: SessionDeps;
  }
  interface FastifyContextConfig {
    /** FR-23: reachable before the privacy notice is acknowledged (/me, the ack, logout only). */
    privacyExempt?: boolean;
    /** T-25: a limit of its own on top of the write budget (ADR-0007). */
    rateLimit?: RouteRule;
  }
}

// __Host- pins the cookie to this exact origin: Secure, Path=/ and no Domain are enforced.
export const SESSION_COOKIE = '__Host-sid';
const ATTRS = 'HttpOnly; Secure; SameSite=Lax';
export const sessionCookie = (token: string, maxAgeS: number) =>
  `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${maxAgeS}; ${ATTRS}`;
export const CLEAR_COOKIE = sessionCookie('', 0);

/** Raised for a missing or foreign resource; the error handler answers 404 (never 403). */
export class NotFoundError extends Error {}

export function registerSessions(app: FastifyInstance, deps: SessionDeps): void {
  app.decorate('sessionDeps', deps);
  app.decorateRequest('session', null);
}

/** The first `__Host-sid` cookie, if it has the token's exact shape (no DB call otherwise). */
export function readToken(header: string | undefined): string | null {
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== SESSION_COOKIE) continue;
    const token = sessionTokenSchema.safeParse(part.slice(eq + 1).trim());
    return token.success ? token.data : null;
  }
  return null;
}

/** The session, null (none), or the Retry-After seconds of an address over its limits (T-25). */
async function authenticate(req: FastifyRequest): Promise<Session | null | number> {
  if (req.session) return req.session;
  const token = readToken(req.headers.cookie);
  if (!token) return null;
  const id = createHash('sha256').update(token).digest();
  const key = id.toString('hex');
  const wait = beforeLookup(req, key);
  if (wait) return wait;
  const { sql, now } = req.server.sessionDeps;
  const row = await repo.touchSession(sql, id, now());
  lookupDone(req, key, row !== null);
  if (!row) return null;
  req.session = {
    id,
    userId: row.user_id,
    tenantId: row.tenant_id,
    role: roleSchema.parse(row.role),
    branchId: row.branch_id,
    privacyAcked: row.privacy_version === PRIVACY_VERSION,
  };
  return req.session;
}

/**
 * preHandler: no valid session → 401 (and the stale cookie is cleared); privacy notice not yet
 * acknowledged → 403 of type PRIVACY_ACK_REQUIRED, unless the route is `privacyExempt`
 * (FR-23, checked before the role so every guarded page is closed alike); other role → 403.
 * T-25: an address over its cookie or failed-lookup budget → 429 before any lookup; a user (or
 * bank) over its budget for this request → 429 after the role check (limits.ts).
 */
export function requireRole(...roles: Role[]): preHandlerAsyncHookHandler {
  return async (req, reply) => {
    const session = await authenticate(req);
    if (typeof session === 'number') return tooMany(reply, session);
    if (!session) {
      if (req.headers.cookie?.includes(SESSION_COOKIE)) reply.header('set-cookie', CLEAR_COOKIE);
      return sendProblem(reply, 401);
    }
    if (!session.privacyAcked && req.routeOptions.config.privacyExempt !== true) {
      return sendProblem(reply, 403, PRIVACY_ACK_REQUIRED);
    }
    if (!roles.includes(session.role)) return sendProblem(reply, 403);
    const wait = afterAuth(req, session);
    if (wait) return tooMany(reply, wait);
  };
}

export const requireSession = requireRole(...roleSchema.options);

/**
 * Gate FIX-01, GET /session: requireSession's lookup, expiry, address limits (Retry-After seconds)
 * and stale-cookie clearing, but no session is null instead of a 401. A GET with no route limit,
 * so afterAuth would never refuse it.
 */
export async function lookupSession(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<Session | null | number> {
  const session = await authenticate(req);
  if (session === null && req.headers.cookie?.includes(SESSION_COOKIE)) {
    reply.header('set-cookie', CLEAR_COOKIE);
  }
  return session;
}

/** The guarded request's session; a route that forgot its guard fails closed (500). */
export function currentSession(req: FastifyRequest): Session {
  if (!req.session) throw new Error('route has no session guard');
  return req.session;
}

/** Runs `fn` in a transaction scoped to the session's bank. No bank (platform admin) → 404. */
export function inTenant<T>(req: FastifyRequest, fn: (tx: TransactionSql) => Promise<T>) {
  const tenantId = currentSession(req).tenantId;
  if (!tenantId) throw new NotFoundError();
  const guard = req.server.overload;
  return withTenant(req.server.sessionDeps.sql, tenantId, fn, (ms) => guard.poolWait(ms));
}

/**
 * Loads one row by id in the session's bank. A malformed id, or an id RLS hides because it belongs
 * to another bank, gives the same 404 as a missing one, so existence is never revealed.
 */
export async function loadInTenant<T>(
  req: FastifyRequest,
  id: unknown,
  fn: (tx: TransactionSql, id: string) => Promise<T | undefined>,
): Promise<T> {
  const parsed = uuidSchema.safeParse(id);
  if (!parsed.success) throw new NotFoundError();
  const row = await inTenant(req, (tx) => fn(tx, parsed.data));
  if (row === undefined || row === null) throw new NotFoundError();
  return row;
}
