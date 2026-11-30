/**
 * TRUST_PROXY: unset → no proxy (the socket address is the client). Otherwise a comma-separated
 * list of the reverse proxies' addresses/CIDRs. Never `true` or a hop count: trusting any
 * X-Forwarded-For would let a client pick its own rate-limit key.
 */
export function parseTrustProxy(value: string | undefined): false | string[] {
  const v = value?.trim();
  if (!v) return false;
  if (v === 'true' || /^[0-9]+$/.test(v)) {
    throw new Error('TRUST_PROXY must list the proxy addresses or CIDRs');
  }
  return v.split(',').map((s) => s.trim());
}

/**
 * The OTP travels in the mail, so in production the SMTP link must be TLS (smtps://) unless it is
 * a relay on the same host.
 */
export function checkSmtpUrl(url: string, production: boolean): string {
  const { protocol, hostname } = new URL(url);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
  if (production && protocol !== 'smtps:' && !local) {
    throw new Error('SMTP_URL must use smtps:// in production');
  }
  return url;
}

/**
 * APP_ORIGIN: comma-separated origins (scheme://host[:port]) allowed to make state-changing API
 * calls (CSRF check in security.ts). Required: without it every browser write would be refused.
 * Each entry must already be in the exact form a browser sends, so a typo cannot silently widen it.
 */
export function parseOrigins(value: string | undefined): string[] {
  const list = (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length === 0) throw new Error('APP_ORIGIN must list at least one origin');
  for (const o of list) {
    if (!URL.canParse(o) || new URL(o).origin !== o) {
      throw new Error(`APP_ORIGIN entry is not an origin: ${o}`);
    }
  }
  return list;
}

/**
 * PUBLIC_BASE_URL: the origin printed in certificate QR codes (FR-19 → the FR-20 verify page).
 * Unset → the first APP_ORIGIN. Must be an origin (scheme://host[:port]); https in production,
 * except on the loopback host (a local production build, e.g. the end-to-end tests).
 */
export function parsePublicBase(value: string | undefined, fallback: string, production: boolean) {
  const v = value?.trim() || fallback;
  if (!URL.canParse(v) || new URL(v).origin !== v) {
    throw new Error(`PUBLIC_BASE_URL is not an origin: ${v}`);
  }
  const { protocol, hostname } = new URL(v);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
  if (production && protocol !== 'https:' && !local) {
    throw new Error('PUBLIC_BASE_URL must use https:// in production');
  }
  return v;
}
