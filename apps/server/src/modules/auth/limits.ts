import type { FastifyReply, FastifyRequest } from 'fastify';
import { sendProblem } from '../../problem.ts';
import { ROUTE_RULES } from '../../rate-limit.ts';
import { rateKey } from './service.ts';
import type { Session } from './session.ts';

// T-25 (ADR-0007): the per-address, per-user and per-bank limits applied by the session guard.
// Every refusal is 429 with Retry-After and happens before the route does any work.

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

export const tooMany = (reply: FastifyReply, waitS: number) =>
  sendProblem(reply.header('retry-after', String(waitS)), 429);

/**
 * Before the session lookup of a request that carries a session token: one hit on the address's
 * cookie budget, and no lookup at all while the address is over its budget of lookups that found
 * no session (random or stale cookies). 0 = go on, else Retry-After seconds. O(1).
 */
export function beforeLookup(req: FastifyRequest): number {
  const { limits } = req.server.sessionDeps;
  const ip = rateKey(req.ip);
  return limits.hit('cookieIp', ip) || limits.peek('badSessionIp', ip);
}

/** A lookup found no valid session for the token this address sent. O(1). */
export function lookupFailed(req: FastifyRequest): void {
  req.server.sessionDeps.limits.hit('badSessionIp', rateKey(req.ip));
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
  const key = ROUTE_RULES[rule] === 'tenant' ? (session.tenantId ?? '') : session.userId;
  return limits.hit(rule, key);
}

/**
 * One export (or certificate PDF) at a time per session: takes the session's slot until the
 * response is closed (sent, failed or abandoned), or answers 429 + Retry-After and returns false.
 */
export function holdExportSlot(req: FastifyRequest, reply: FastifyReply, session: Session) {
  const { limits } = req.server.sessionDeps;
  const release = limits.exportSlot(session.id.toString('hex'));
  if (!release) {
    tooMany(reply, limits.rules.slotRetryAfterS);
    return false;
  }
  reply.raw.once('close', release);
  return true;
}
