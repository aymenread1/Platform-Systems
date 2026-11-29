import { otpRequestSchema, otpVerifySchema } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { sendProblem } from '../../problem.ts';
import type { Mailer } from './mailer.ts';
import { type AuthDeps, requestOtp, SESSION_MAX_MS, verifyOtp } from './service.ts';

export interface AuthOptions {
  hmacKey: Buffer;
  mailer: Mailer;
  now?: () => Date;
}

// __Host- pins the cookie to this exact origin: Secure, Path=/ and no Domain are enforced.
export const SESSION_COOKIE = '__Host-sid';
const COOKIE_ATTRS = `Path=/; Max-Age=${SESSION_MAX_MS / 1000}; HttpOnly; Secure; SameSite=Lax`;

export function registerAuth(app: FastifyInstance, deps: AuthDeps & { mailer: Mailer }): void {
  app.addHook('onSend', async (req, reply) => {
    if (req.url.startsWith('/api/v1/auth/')) reply.header('cache-control', 'no-store');
  });

  app.post('/api/v1/auth/otp/request', async (req, reply) => {
    const body = otpRequestSchema.safeParse(req.body);
    if (!body.success) return sendProblem(reply, 422);
    const result = await requestOtp(deps, body.data.email, req.ip);
    if (result.kind === 'limited') {
      return sendProblem(reply.header('retry-after', String(result.retryAfter)), 429);
    }
    if (result.deliver) {
      // Not awaited: waiting for SMTP would make registered emails measurably slower.
      deps.mailer.sendOtp(body.data.email, result.deliver).catch((err: unknown) => {
        const code = (err as { code?: unknown }).code;
        req.log.error({ code: typeof code === 'string' ? code : undefined }, 'otp mail failed');
      });
    }
    return reply.code(202).send({ status: 'accepted' });
  });

  app.post('/api/v1/auth/otp/verify', async (req, reply) => {
    const body = otpVerifySchema.safeParse(req.body);
    if (!body.success) return sendProblem(reply, 422);
    const result = await verifyOtp(deps, body.data.email, body.data.code);
    if (result.kind === 'rejected') return sendProblem(reply, 401);
    return reply
      .header('set-cookie', `${SESSION_COOKIE}=${result.token}; ${COOKIE_ATTRS}`)
      .send({ role: result.role });
  });
}
