import type { FastifyRequest } from 'fastify';

/**
 * What a request log line may show of the URL: the path only — never the query string, which can
 * carry names and e-mails (e.g. /reports/trainees?q=…) — and never a certificate verify token
 * (/verify/<redacted>). The path is also checked percent-decoded, so /%76erify/… is redacted too.
 * O(|url|).
 */
export function logPath(url: string): string {
  const path = url.split(/[?#]/, 1)[0] as string;
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    decoded = path; // malformed escapes: judge the raw path
  }
  return /^\/+verify\//i.test(decoded) ? '/verify/<redacted>' : path;
}

/** Fastify's `req` log serializer with the URL reduced by logPath. */
export function serializeReq(req: FastifyRequest) {
  return {
    method: req.method,
    url: logPath(req.url),
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket.remotePort,
  };
}
