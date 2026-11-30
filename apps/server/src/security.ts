import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sendProblem } from './problem.ts';

// The built SPA loads only its own module script and stylesheet plus the Google Fonts CSS/files.
// Preact sets styles through the CSSOM, so no 'unsafe-inline' is needed.
export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** Path test for caching/SPA fallback only — never for access control (raw URL, may be encoded). */
export const isApi = (url: string) =>
  url === '/api' || url.startsWith('/api/') || url.startsWith('/api?');

/**
 * CSRF defence for every state-changing request, whatever its path (a path test on the raw URL can
 * be dodged with /%61pi/...): a present Origin must be allow-listed; without one,
 * a browser's Sec-Fetch-Site must not say the request came from another site. Non-browser
 * clients send neither and pass (they hold no victim's cookie).
 */
export function originAllowed(req: FastifyRequest, allowed: readonly string[]): boolean {
  if (!UNSAFE.has(req.method)) return true;
  const origin = req.headers.origin;
  if (origin !== undefined) return allowed.includes(origin);
  const site = req.headers['sec-fetch-site'];
  return site !== 'cross-site' && site !== 'same-site';
}

export interface SecurityOptions {
  allowedOrigins: readonly string[];
  hsts: boolean;
}

export function registerSecurity(app: FastifyInstance, opts: SecurityOptions): void {
  app.addHook('onRequest', async (req, reply) => {
    if (!originAllowed(req, opts.allowedOrigins)) return sendProblem(reply, 403);
  });
  app.addHook('onSend', async (req, reply) => {
    reply.header('content-security-policy', CSP);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('x-frame-options', 'DENY');
    if (opts.hsts) reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    if (isApi(req.url)) reply.header('cache-control', 'no-store');
  });
}
