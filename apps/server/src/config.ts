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
