import type { FastifyReply, FastifyRequest } from 'fastify';
import { sendProblem } from '../../problem.ts';
import { ROUTE_RULES, type RouteRule, SLOT_RULES } from '../../rate-limit.ts';
import { rateKey } from './service.ts';
import type { Session } from './session.ts';

// T-25 (ADR-0007): the per-address, per-user and per-bank limits applied by the session guard.
// Every refusal is 429 with Retry-After and happens before the route does any work.

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

export const tooMany = (reply: FastifyReply, waitS: number) =>
  sendProblem(reply.header('retry-after', String(waitS)), 429);

/**
 * Before the session lookup of a request that carries a session token (`tokenKey`: its hash, hex):
 * one hit on the address's cookie budget, and no lookup at all while the address is over its
 * budget of lookups that found no session (random or stale cookies), unless this token was found
 * valid within the last minute (the other users behind the same NAT keep working). The lookup
 * itself still runs, so a revoked session is refused as before. 0 = go on, else Retry-After. O(1).
 */
export function beforeLookup(req: FastifyRequest, tokenKey: string): number {
  const { limits } = req.server.sessionDeps;
  const ip = rateKey(req.ip);
  const wait = limits.hit('cookieIp', ip);
  if (wait || limits.recentlyValid(tokenKey)) return wait;
  return limits.peek('badSessionIp', ip);
}

/** After the lookup: a failure counts on the address's budget; a success is remembered. O(1). */
export function lookupDone(req: FastifyRequest, tokenKey: string, found: boolean): void {
  const { limits } = req.server.sessionDeps;
  if (found) limits.sawValid(tokenKey);
  else limits.hit('badSessionIp', rateKey(req.ip));
}

/**
 * After the role check: every state-changing request counts on the user's write budget (trainee:
 * learnWrite; any other role: adminWrite), then on the route's own limit if it names one
 * (`config.rateLimit`, keyed by user or bank). 0 = go on, else Retry-After seconds. O(1).
 */
export function afterAuth(req: FastifyRequest, session: Session): number {
  const { limits } = req.server.sessionDeps;
  if (!SAFE.has(req.method)) {
    const rule = session.role === 'trainee' ? 'learnWrite' : 'adminWrite';
    const wait = limits.hit(rule, session.userId);
    if (wait) return wait;
  }
  const rule = req.routeOptions.config.rateLimit;
  if (!rule) return 0;
  const key = ruleKey(rule, session);
  // The per-bank file limits only refuse here; holdExportSlot counts the export once it starts.
  return SLOT_RULES.has(rule) ? limits.peek(rule, key) : limits.hit(rule, key);
}

const ruleKey = (rule: RouteRule, session: Session) =>
  ROUTE_RULES[rule] === 'tenant' ? (session.tenantId ?? '') : session.userId;

/**
 * One export (or certificate PDF) at a time per user (all of the user's sessions): takes the
 * user's slot until the response is closed (sent, failed or abandoned), then counts the export on
 * the route's per-bank limit, so an invalid query or a refused slot costs the bank nothing.
 * Refused → 429 + Retry-After (the slot freed again) and false.
 */
export function holdExportSlot(req: FastifyRequest, reply: FastifyReply, session: Session) {
  const { limits } = req.server.sessionDeps;
  const release = limits.exportSlot(session.userId);
  if (!release) {
    tooMany(reply, limits.rules.slotRetryAfterS);
    return false;
  }
  const rule = req.routeOptions.config.rateLimit;
  const wait = rule ? limits.hit(rule, ruleKey(rule, session)) : 0;
  if (wait) {
    release();
    tooMany(reply, wait);
    return false;
  }
  reply.raw.once('close', release);
  return true;
}
