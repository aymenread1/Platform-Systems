import type { Sql } from 'postgres';

// The app role has no direct access to otp_challenges and cannot insert sessions; both steps go
// through SECURITY DEFINER functions (db/migrations/002_auth.sql) that hold the rules. Since 004
// verification and logout also write their audit rows inside those functions (FR-22).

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
  v: {
    email: string;
    hash: Buffer;
    now: Date;
    sessionId: Buffer;
    sessionExpires: Date;
    ip: string;
  },
): Promise<string | null> {
  const [r] = await sql<[{ role: string | null }]>`
    select auth_verify_otp(${v.email}, ${v.hash}, ${v.now}, ${v.sessionId}, ${v.sessionExpires},
                           ${v.ip}) as role`;
  return r.role;
}

/** Per-client verify limit; returns seconds to wait (0 = allowed and counted). */
export async function verifyLimit(sql: Sql, ip: string, now: Date): Promise<number> {
  const [r] = await sql<[{ wait: number }]>`select auth_verify_limit(${ip}, ${now}) as wait`;
  return r.wait;
}

export interface SessionRow {
  user_id: string;
  tenant_id: string | null;
  role: string;
  branch_id: string | null;
  privacy_version: number | null;
}

/** Valid session → its user, and last_seen_at moves to `now`; otherwise null (see 003_sessions). */
export async function touchSession(sql: Sql, id: Buffer, now: Date): Promise<SessionRow | null> {
  const [r] = await sql<SessionRow[]>`select * from auth_session_touch(${id}, ${now})`;
  return r ?? null;
}

/** Ends the session and writes its `auth.logout` audit row (FR-22), once. */
export async function endSession(sql: Sql, id: Buffer, ip: string): Promise<void> {
  await sql`select auth_session_end(${id}, ${ip})`;
}
