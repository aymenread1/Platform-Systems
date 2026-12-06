// T-25 (ADR-0007): the app with chosen limits on a test clock, requests from a chosen client
// address (X-Forwarded-For from loopback, trusted here), and session rows read back.
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { type AppOptions, buildApp } from '../../apps/server/src/app.ts';
import * as a from './admin-helpers.ts';
import type * as h from './helpers.ts';

export const MIN = 60_000;

/** The limiters' clock (ms); tests move it to cross window edges. */
export const limitClock = { ms: 1_000_000 };

export function build(
  dbs: h.Dbs,
  over: Pick<AppOptions, 'rateLimits' | 'overload' | 'pdf'> = {},
  sql = dbs.db,
): Promise<FastifyInstance> {
  return buildApp({
    sql,
    trustProxy: ['127.0.0.1'],
    limitClock: () => limitClock.ms,
    auth: {
      hmacKey: Buffer.alloc(32, 7),
      certKeys: { current: Buffer.alloc(32, 9) },
      mailer: { sendOtp: async () => undefined },
      now: () => new Date(a.CLOCK),
    },
    ...over,
  });
}

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

/** One request with a session cookie (or a raw cookie value) from client address `ip`. */
export function call(
  server: FastifyInstance,
  method: Method,
  url: string,
  opts: { token?: string; ip?: string; body?: unknown } = {},
) {
  const headers: Record<string, string> = { 'x-forwarded-for': opts.ip ?? '198.51.100.1' };
  if (opts.token !== undefined) headers.cookie = `__Host-sid=${opts.token}`;
  if (opts.body === undefined) return server.inject({ method, url, headers });
  headers['content-type'] = 'application/json';
  return server.inject({ method, url, headers, payload: JSON.stringify(opts.body) });
}

/** A well-formed token that matches no session. */
export const randomToken = () => randomBytes(32).toString('base64url');
