import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto';
import type { Sql } from 'postgres';
import * as repo from './repo.ts';

// Code lifetime, attempt and rate limits live in the database functions (002_auth.sql).
export const SESSION_MAX_MS = 12 * 60 * 60_000;

export interface AuthDeps {
  sql: Sql;
  hmacKey: Buffer;
  now: () => Date;
}

/** HMAC bound to the email, so a stolen hash cannot be checked offline without the key. */
export function hashCode(key: Buffer, email: string, code: string): Buffer {
  return createHmac('sha256', key).update(`${email}\n${code}`).digest();
}

/** Rate-limit key: drops an IPv6 zone and unwraps IPv4-mapped IPv6 (::ffff:a.b.c.d). */
export function clientKey(ip: string): string {
  const bare = ip.replace(/%.*$/, '');
  return /^::ffff:(\d{1,3}(\.\d{1,3}){3})$/i.exec(bare)?.[1] ?? bare;
}

/** The 8 groups of an IPv6 address (`::` expanded), or null when it is not one. O(n). */
function ipv6Groups(ip: string): string[] | null {
  if (!ip.includes(':') || ip.includes('.')) return null;
  const [head = '', tail, extra] = ip.split('::');
  if (extra !== undefined) return null;
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const missing = 8 - left.length - right.length;
  if (tail === undefined ? missing !== 0 : missing < 1) return null;
  const groups = [...left, ...Array<string>(tail === undefined ? 0 : missing).fill('0'), ...right];
  return groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g)) ? groups : null;
}

/**
 * Rate-limit key, as the database limits do (003): clientKey, and an IPv6 client keyed by its
 * /64 (one subscriber usually holds a whole /64, so per-address limits would be free to dodge).
 * e.g. 2001:db8:1:2:aa::1 → 2001:db8:1:2::/64. IPv4 stays as is. O(n).
 */
export function rateKey(ip: string): string {
  const bare = clientKey(ip);
  const g = ipv6Groups(bare);
  if (!g) return bare;
  const prefix = g.slice(0, 4).map((x) => Number.parseInt(x, 16).toString(16));
  return `${prefix.join(':')}::/64`;
}

export type RequestResult =
  | { kind: 'accepted'; deliver?: string }
  | { kind: 'limited'; retryAfter: number };

/**
 * Issues a code. Unknown, disabled and disabled-bank emails get a stored challenge too, so the
 * response and the limits behave the same for every email; only `deliver` differs.
 */
export async function requestOtp(
  deps: AuthDeps,
  email: string,
  ip: string,
): Promise<RequestResult> {
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const r = await repo.issueChallenge(deps.sql, {
    email,
    ip: clientKey(ip),
    hash: hashCode(deps.hmacKey, email, code),
    now: deps.now(),
  });
  if (r.retryAfter > 0) return { kind: 'limited', retryAfter: r.retryAfter };
  return r.deliver ? { kind: 'accepted', deliver: code } : { kind: 'accepted' };
}

export type VerifyResult =
  | { kind: 'ok'; role: string; token: string }
  | { kind: 'rejected' }
  | { kind: 'limited'; retryAfter: number };

export async function verifyOtp(
  deps: AuthDeps,
  email: string,
  code: string,
  ip: string,
): Promise<VerifyResult> {
  const now = deps.now();
  const retryAfter = await repo.verifyLimit(deps.sql, clientKey(ip), now);
  if (retryAfter > 0) return { kind: 'limited', retryAfter };
  const token = randomBytes(32).toString('base64url');
  const role = await repo.verifyChallenge(deps.sql, {
    email,
    hash: hashCode(deps.hmacKey, email, code),
    now,
    sessionId: createHash('sha256').update(token).digest(),
    sessionExpires: new Date(now.getTime() + SESSION_MAX_MS),
    ip: clientKey(ip),
  });
  return role ? { kind: 'ok', role, token } : { kind: 'rejected' };
}
