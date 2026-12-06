import type { TransactionSql } from 'postgres';

// Every function runs inside the caller's tenant transaction (inTenant): RLS limits attempts to
// the session's bank, and each query also filters by the session user.

export interface QuestionRow {
  id: string;
  version: number;
  body: unknown;
}

/** The current published placement questions, in test order. O(n log n) for n questions. */
export function publishedQuestions(tx: TransactionSql): Promise<QuestionRow[]> {
  return tx<QuestionRow[]>`
    select id, version, body from content_published
    where kind = 'placement_q' order by position, id`;
}

/** Which of `ids` are placement questions released once (published or archived since). */
export async function releasedIds(tx: TransactionSql, ids: readonly string[]): Promise<string[]> {
  const rows = await tx<Array<{ id: string }>>`
    select distinct id from content_released
    where kind = 'placement_q' and id = any(${ids as string[]}::uuid[])`;
  return rows.map((r) => r.id);
}

export interface AttemptRow {
  id: string;
  score: string;
  level: string;
  created_at: Date;
}

/** The user's attempts, oldest first (A-02 allows about one a month, so the list stays short). */
export function attemptsOf(tx: TransactionSql, userId: string): Promise<AttemptRow[]> {
  return tx<AttemptRow[]>`
    select id, score::text as score, level, created_at from placement_attempts
    where user_id = ${userId} order by created_at, id`;
}

/** Serialises submissions of one user until the transaction ends (idempotency and A-02). */
export async function lockUser(tx: TransactionSql, userId: string): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended(${`placement:${userId}`}, 0))`;
}

export async function findByKey(
  tx: TransactionSql,
  userId: string,
  idemKey: string,
): Promise<AttemptRow | undefined> {
  const [row] = await tx<AttemptRow[]>`
    select id, score::text as score, level, created_at from placement_attempts
    where user_id = ${userId} and idem_key = ${idemKey}`;
  return row;
}

export interface NewAttempt {
  tenantId: string;
  userId: string;
  answers: Array<{ questionId: string; version: number; answerIndex: number }>;
  score: number;
  level: string;
  idemKey: string;
  at: Date;
}

export async function insertAttempt(tx: TransactionSql, a: NewAttempt): Promise<AttemptRow> {
  // INSERT … RETURNING yields exactly one row or throws.
  const rows = await tx<AttemptRow[]>`
    insert into placement_attempts (tenant_id, user_id, answers, score, level, idem_key, created_at)
    values (${a.tenantId}, ${a.userId}, ${JSON.stringify(a.answers)}::text::jsonb, ${a.score},
            ${a.level}, ${a.idemKey}, ${a.at})
    returning id, score::text as score, level, created_at`;
  return rows[0] as AttemptRow;
}
