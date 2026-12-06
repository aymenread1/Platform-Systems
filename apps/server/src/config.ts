import { isIP } from 'node:net';

/**
 * TRUST_PROXY: `none` → no proxy (the socket address is the client). Otherwise a comma-separated
 * list of the reverse proxies' addresses/CIDRs. Never `true` or a hop count: trusting any
 * X-Forwarded-For would let a client pick its own rate-limit key. In production it must be set
 * explicitly (`none` included): behind an unlisted proxy every client would share the proxy's
 * address, and so one rate-limit key. Unset outside production → none.
 */
export function parseTrustProxy(value: string | undefined, production = false): false | string[] {
  const v = value?.trim();
  if (!v) {
    if (production) throw new Error('TRUST_PROXY is required in production (proxy list or none)');
    return false;
  }
  if (v === 'none') return false;
  if (v === 'true' || /^[0-9]+$/.test(v)) {
    throw new Error('TRUST_PROXY must list the proxy addresses or CIDRs');
  }
  return v.split(',').map((s) => s.trim());
}

/**
 * CERT_VERIFY_KEY (required, ≥ 32 bytes) and CERT_VERIFY_KEY_PREVIOUS (optional, ≥ 32 bytes, not
 * the same): the certificate verify-token keys (FR-19), separate from OTP_HMAC_KEY. Each must be
 * different from the OTP key, so neither secret can stand in for the other.
 */
export function parseCertKeys(
  current: string | undefined,
  previous: string | undefined,
  otpKey: Buffer,
): { current: Buffer; previous: Buffer | null } {
  const key = (name: string, v: string) => {
    const b = Buffer.from(v);
    if (b.length < 32) throw new Error(`${name} must be at least 32 bytes`);
    if (b.equals(otpKey)) throw new Error(`${name} must differ from OTP_HMAC_KEY`);
    return b;
  };
  if (!current) throw new Error('CERT_VERIFY_KEY is required');
  const cur = key('CERT_VERIFY_KEY', current);
  const prev = previous?.trim() ? key('CERT_VERIFY_KEY_PREVIOUS', previous) : null;
  if (prev?.equals(cur))
    throw new Error('CERT_VERIFY_KEY_PREVIOUS must differ from CERT_VERIFY_KEY');
  return { current: cur, previous: prev };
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

const HOST_NAME =
  /^(?=.*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/**
 * HOST: the address the server listens on. Unset → 0.0.0.0 (every interface): the RUNBOOK §1
 * deployment is a container behind a load balancer on another host, which cannot reach a
 * container's loopback. Set 127.0.0.1 when the proxy runs on the same host (RUNBOOK §3).
 * An IP literal or a host name; anything else (a URL, a port, a list) is refused at startup.
 */
export function parseHost(value: string | undefined): string {
  const v = value?.trim();
  if (!v) return '0.0.0.0';
  if (isIP(v) || HOST_NAME.test(v)) return v;
  throw new Error('HOST must be an IP address or a host name');
}

/** The scope a listen address opens, logged at startup so an all-interfaces bind is explicit. */
export function listenScope(host: string): 'all-interfaces' | 'loopback' | 'specific' {
  if (host === '0.0.0.0' || host === '::') return 'all-interfaces';
  if (host === '::1' || host === 'localhost' || /^127\./.test(host)) return 'loopback';
  return 'specific';
}
