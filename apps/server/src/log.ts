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

// A type alias, not an interface: the logger's serializer type needs its implicit index signature.
export type SafeErr = {
  type: string;
  message: string;
  code?: string;
  statusCode?: number;
  stack: string;
};

/**
 * What an unhandled-error log line may show (gate D-32): the class, message, string code, status
 * and stack. Never the whole object: a postgres.js error carries `detail` (Key (email)=(...)),
 * `parameters` (the bound request values) and `query`; a thrown non-Error is named by its type.
 */
export function safeErr(err: unknown): SafeErr {
  if (!(err instanceof Error))
    return { type: err === null ? 'null' : typeof err, message: '', stack: '' };
  const { code, statusCode } = err as { code?: unknown; statusCode?: unknown };
  return {
    type: err.name,
    message: err.message,
    ...(typeof code === 'string' && { code }),
    ...(typeof statusCode === 'number' && { statusCode }),
    stack: err.stack ?? '',
  };
}
