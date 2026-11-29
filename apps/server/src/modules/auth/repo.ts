import type { Sql } from 'postgres';

// The app role has no direct access to otp_challenges and cannot insert sessions; both steps go
// through SECURITY DEFINER functions (db/migrations/002_auth.sql) that hold the rules.

export interface IssueResult {
  retryAfter: number;
  deliver: boolean;
}

export async function issueChallenge(
  sql: Sql,
  c: { email: string; ip: string; hash: Buffer; now: Date },
): Promise<IssueResult> {
  const [r] = await sql<[{ retry_after: number; deliver: boolean }]>`
    select retry_after, deliver from auth_request_otp(${c.email}, ${c.ip}, ${c.hash}, ${c.now})`;
  return { retryAfter: r.retry_after, deliver: r.deliver };
}

/** Returns the signed-in user's role, or null for any failure. */
export async function verifyChallenge(
  sql: Sql,
  v: { email: string; hash: Buffer; now: Date; sessionId: Buffer; sessionExpires: Date },
): Promise<string | null> {
  const [r] = await sql<[{ role: string | null }]>`
    select auth_verify_otp(${v.email}, ${v.hash}, ${v.now}, ${v.sessionId}, ${v.sessionExpires})
      as role`;
  return r.role;
}
