import {
  meResponseSchema,
  otpRequestSchema,
  otpVerifySchema,
  sessionResponseSchema,
} from '@beh/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { sendProblem } from '../../problem.ts';
import { tooMany } from './limits.ts';
import type { Mailer } from './mailer.ts';
import * as repo from './repo.ts';
import { type AuthDeps, clientKey, requestOtp, SESSION_MAX_MS, verifyOtp } from './service.ts';
import {
  CLEAR_COOKIE,
  currentSession,
  lookupSession,
  requireSession,
  type Session,
  sessionCookie,
} from './session.ts';

export interface AuthOptions {
  hmacKey: Buffer;
  mailer: Mailer;
  now?: () => Date;
}

const limited = (reply: FastifyReply, retryAfter: number) =>
  sendProblem(reply.header('retry-after', String(retryAfter)), 429);

// Gate D-34: the two unauthenticated writes take at most 4 KiB (a valid body is under 300 bytes);
// Fastify's default would buffer and parse up to 1 MiB for anyone.
export const OTP_BODY_LIMIT = 4096;

export function registerAuth(app: FastifyInstance, deps: AuthDeps & { mailer: Mailer }): void {
  const small = { bodyLimit: OTP_BODY_LIMIT };
  app.post('/api/v1/auth/otp/request', small, async (req, reply) => {
    const body = otpRequestSchema.safeParse(req.body);
    if (!body.success) return sendProblem(reply, 422);
    const result = await requestOtp(deps, body.data.email, req.ip);
    if (result.kind === 'limited') return limited(reply, result.retryAfter);
    if (result.deliver) {
      // Not awaited: waiting for SMTP would make registered emails measurably slower.
      deps.mailer.sendOtp(body.data.email, result.deliver).catch((err: unknown) => {
        const code = (err as { code?: unknown }).code;
        req.log.error({ code: typeof code === 'string' ? code : undefined }, 'otp mail failed');
      });
    }
    return reply.code(202).send({ status: 'accepted' });
  });

  app.post('/api/v1/auth/otp/verify', small, async (req, reply) => {
    const body = otpVerifySchema.safeParse(req.body);
    if (!body.success) return sendProblem(reply, 422);
    const result = await verifyOtp(deps, body.data.email, body.data.code, req.ip);
    if (result.kind === 'limited') return limited(reply, result.retryAfter);
    if (result.kind === 'rejected') return sendProblem(reply, 401);
    return reply
      .header('set-cookie', sessionCookie(result.token, SESSION_MAX_MS / 1000))
      .send({ role: result.role });
  });

  // FR-23: /me and logout stay reachable before the privacy notice is acknowledged.
  const exempt = { preHandler: requireSession, config: { privacyExempt: true } };
  app.post('/api/v1/auth/logout', exempt, async (req, reply) => {
    await repo.endSession(deps.sql, currentSession(req).id, clientKey(req.ip));
    return reply.header('set-cookie', CLEAR_COOKIE).code(204).send();
  });

  app.get('/api/v1/me', exempt, async (req) => meOf(currentSession(req)));

  // Gate FIX-01: the app's first call. Signed out is an answer (me: null), not a 401 the browser
  // logs on the sign-in page; a session found is /me's answer and grants nothing more.
  app.get('/api/v1/session', async (req, reply) => {
    const session = await lookupSession(req, reply);
    if (typeof session === 'number') return tooMany(reply, session);
    return sessionResponseSchema.parse({ me: session && meOf(session) });
  });
}

function meOf({ role, tenantId, privacyAcked }: Session) {
  return meResponseSchema.parse({ role, tenantId, privacyAcked });
}
