import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sendProblem } from './problem.ts';

// The built SPA loads only its own scripts, stylesheets and self-hosted fonts: no third-party
// origin, so no request (and no visitor IP) leaves the in-Kingdom deployment (NFR-10). Preact sets
// styles through the CSSOM, so no 'unsafe-inline' is needed.
export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** Features browsers recognise today (an unknown one is logged as a console error), all denied. */
export const PERMISSIONS_POLICY = [
  'accelerometer',
  'camera',
  'display-capture',
  'geolocation',
  'gyroscope',
  'magnetometer',
  'microphone',
  'midi',
  'payment',
  'usb',
]
  .map((f) => `${f}=()`)
  .join(', ');

/** Content-hashed build output: its URL changes whenever its bytes do, so it may be kept forever. */
export const IMMUTABLE = 'public, max-age=31536000, immutable';
const HASHED = /[\\/]assets[\\/][\w.-]+-[\w-]{8,}\.(?:js|css|woff2|svg|png)(?:\.br|\.gz)?$/;
/**
 * The file the static server is sending (its path on disk, never the URL; the .br/.gz copy when
 * one is chosen) is a hashed asset.
 */
export const isHashedAsset = (file: string) => HASHED.test(file);

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** Path test for the SPA fallback only — never for access control or caching (raw URL). */
export const isApi = (url: string) =>
  url === '/api' || url.startsWith('/api/') || url.startsWith('/api?');

const FILE_EXT = /\.[A-Za-z0-9]+$/;
/**
 * The path names a file, never a SPA route (the web app uses hash routes): anything under
 * /assets and any last segment with an extension. A missing one is 404, not the shell (NFR-11).
 */
export function isFilePath(url: string): boolean {
  const raw = url.split('?', 1)[0] ?? '';
  let p = raw;
  try {
    p = decodeURIComponent(raw);
  } catch {
    return true; // malformed escapes: never a route of ours
  }
  if (p === '/assets' || p.startsWith('/assets/')) return true;
  return FILE_EXT.test(p.slice(p.lastIndexOf('/') + 1));
}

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
  app.addHook('onSend', async (_req, reply) => {
    reply.header('content-security-policy', CSP);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('x-frame-options', 'DENY');
    // Gate D-35: no powerful feature is used (clipboard write and speech synthesis need none), no
    // cross-origin window keeps a handle on ours, and no other origin may embed a response.
    reply.header('permissions-policy', PERMISSIONS_POLICY);
    reply.header('cross-origin-opener-policy', 'same-origin');
    reply.header('cross-origin-resource-policy', 'same-origin');
    if (opts.hsts) reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    // no-store unless a handler chose a policy (the static server does, for hashed assets only).
    // Never decided from the raw URL: /%61pi/... reaches the /api routes too.
    if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
  });
}
