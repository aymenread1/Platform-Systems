import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * FR-19 verify token: HMAC-SHA256 of the certificate id under CERT_VERIFY_KEY — a secret of its
 * own (never the OTP key), so rotating the sign-in key leaves every certificate link intact and a
 * leaked OTP key cannot forge one. 256 bits, base64url (43 chars), independent of the serial.
 *
 * Only sha256(token) is stored. The public page verifies by that hash alone, so a printed link
 * keeps working whatever happens to the keys; a key is needed only to re-derive the link for its
 * holder (GET /learn/certificate and the PDF's QR code). Rotation: the new key becomes
 * CERT_VERIFY_KEY and the old one CERT_VERIFY_KEY_PREVIOUS; a certificate issued under either is
 * re-derived by trying the current key, then the previous one, against its stored hash. Each key
 * has an id (a fingerprint) for logs and operations. O(1).
 */
export function verifyToken(secret: Buffer, certificateId: string): string {
  const key = createHmac('sha256', secret).update('beh:certificate-verify:v1').digest();
  return createHmac('sha256', key).update(certificateId).digest('base64url');
}

/** The stored form of a token: sha256 of its text, whatever the text is. O(|token|). */
export const tokenHash = (token: string): Buffer => createHash('sha256').update(token).digest();

/** The shape of a token this server issues; anything else can never match. */
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** The verify keys: the current one issues, the previous one (if any) still re-derives. */
export interface CertKeys {
  current: Buffer;
  previous?: Buffer | null;
}

/** A key's id: 8 hex chars of a domain-separated hash (identifies it, reveals nothing). O(1). */
export const keyId = (key: Buffer): string =>
  createHash('sha256').update('beh:certificate-key-id:v1').update(key).digest('hex').slice(0, 8);

/**
 * The holder's token: derived with the current key, else the previous one, whichever matches the
 * stored hash; null when neither does (the certificate predates both keys). O(1).
 */
export function holderToken(keys: CertKeys, certificateId: string, stored: Buffer): string | null {
  for (const key of [keys.current, keys.previous]) {
    if (!key) continue;
    const token = verifyToken(key, certificateId);
    // the stored hash is always 32 bytes (CHECK in 016), like every sha256
    if (timingSafeEqual(tokenHash(token), stored)) return token;
  }
  return null;
}

/** A certificate whose stored hash matches no configured key (409 CERTIFICATE_KEY_RETIRED). */
export class CertificateKeyRetiredError extends Error {}
