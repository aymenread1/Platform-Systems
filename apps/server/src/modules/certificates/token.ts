import { createHash, createHmac } from 'node:crypto';

/**
 * FR-19 verify token: HMAC-SHA256 of the certificate id under a key derived from the server's
 * HMAC secret (domain-separated, so it never equals an OTP hash). 256 bits, base64url (43 chars),
 * unguessable without the secret and independent of the serial. Only sha256(token) is stored;
 * the server re-derives the token for its holder (GET /learn/certificate), so it is never kept.
 * Rotating the secret changes every token (old verify links then answer 404). O(1).
 */
export function verifyToken(secret: Buffer, certificateId: string): string {
  const key = createHmac('sha256', secret).update('beh:certificate-verify:v1').digest();
  return createHmac('sha256', key).update(certificateId).digest('base64url');
}

/** The stored form of a token: sha256 of its text, whatever the text is. O(|token|). */
export const tokenHash = (token: string): Buffer => createHash('sha256').update(token).digest();

/** The shape of a token this server issues; anything else can never match. */
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
