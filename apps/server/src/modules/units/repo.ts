import type { TransactionSql } from 'postgres';

// Every function runs inside the caller's tenant transaction (inTenant): RLS limits attempts and
// completions to the session's bank, and each query also filters by the session user. Content is
// global and read through the content_published / content_released views (no drafts).

export interface ContentRow {
  id: string;
  version: number;
  position: number;
  body: unknown;
}

/** The published units in course order. O(u log u). */
export function publishedUnits(tx: TransactionSql): Promise<ContentRow[]> {
  return tx<ContentRow[]>`
    select id, version, position, body from content_published
    where kind = 'unit' order by position, id`;
}

/** One published unit; undefined for an unknown id, a draft-only unit or another kind. */
export async function publishedUnit(
  tx: TransactionSql,
  unitId: string,
): Promise<ContentRow | undefined> {
  const [row] = await tx<ContentRow[]>`
    select id, version, position, body from content_published
    where kind = 'unit' and id = ${unitId}`;
  return row;
}

/** The unit's published phrases or quiz questions, in order. O(n log n). */
export function childrenOf(
  tx: TransactionSql,
  unitId: string,
  kind: 'phrase' | 'quiz_q',
): Promise<ContentRow[]> {
  return tx<ContentRow[]>`
    select id, version, position, body from content_published
    where kind = ${kind} and parent_id = ${unitId} order by position, id`;
}

/** Released (published or archived) bodies of exact (id, version) pairs, to re-read a correction. */
export function releasedVersions(
  tx: TransactionSql,
  pairs: ReadonlyArray<{ questionId: string; version: number }>,
): Promise<Array<{ id: string; version: number; body: unknown }>> {
  const ids = pairs.map((p) => p.questionId);
  const versions = pairs.map((p) => p.version);
  return tx<Array<{ id: string; version: number; body: unknown }>>`
    select r.id, r.version, r.body
    from unnest(${ids}::uuid[], ${versions}::int[]) as p(id, version)
    join content_released r on r.id = p.id and r.version = p.version and r.kind = 'quiz_q'`;
}

export interface ProgressRow {
  unit_id: string;
  attempts: number;
  last_right: number;
  last_total: number;
  last_at: Date;
  best_right: number;
  best_total: number;
}

/**
 * Per unit the user attempted: the number of attempts, the latest result and the best one
 * (highest ratio right/total, latest among equals). One pass over the user's attempts, read with
 * the (tenant_id, user_id, unit_id, created_at) index. O(a log a).
 */
export function progressOf(tx: TransactionSql, userId: string): Promise<ProgressRow[]> {
  return tx<ProgressRow[]>`
    select distinct on (unit_id) unit_id,
      (count(*) over w)::int as attempts,
      correct as last_right, total as last_total, created_at as last_at,
      first_value(correct) over b as best_right, first_value(total) over b as best_total
    from quiz_attempts where user_id = ${userId}
    window w as (partition by unit_id),
           b as (partition by unit_id order by correct::numeric / total desc, created_at desc, id desc)
    order by unit_id, created_at desc, id desc`;
}

export interface CompletionRow {
  unit_id: string;
  completed_at: Date;
}

export function completionsOf(tx: TransactionSql, userId: string): Promise<CompletionRow[]> {
  return tx<CompletionRow[]>`
    select unit_id, completed_at from unit_completions where user_id = ${userId}`;
}

/** Serialises quiz submissions of one user until the transaction ends (idempotency). */
export async function lockUser(tx: TransactionSql, userId: string): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended(${`quiz:${userId}`}, 0))`;
}

export interface AttemptRow {
  id: string;
  unit_id: string;
  answers: Array<{ questionId: string; version: number; answerIndex: number }>;
  correct: number;
  total: number;
  created_at: Date;
}

export async function findByKey(
  tx: TransactionSql,
  userId: string,
  idemKey: string,
): Promise<AttemptRow | undefined> {
  const [row] = await tx<AttemptRow[]>`
    select id, unit_id, answers, correct, total, created_at from quiz_attempts
    where user_id = ${userId} and idem_key = ${idemKey}`;
  return row;
}

export interface NewAttempt {
  tenantId: string;
  userId: string;
  unitId: string;
  unitVersion: number;
  answers: AttemptRow['answers'];
  correct: number;
  total: number;
  idemKey: string;
  at: Date;
}

export async function insertAttempt(tx: TransactionSql, a: NewAttempt): Promise<AttemptRow> {
  // INSERT … RETURNING yields exactly one row or throws.
  const rows = await tx<AttemptRow[]>`
    insert into quiz_attempts
      (tenant_id, user_id, unit_id, unit_version, answers, correct, total, idem_key, created_at)
    values (${a.tenantId}, ${a.userId}, ${a.unitId}, ${a.unitVersion},
            ${JSON.stringify(a.answers)}::text::jsonb, ${a.correct}, ${a.total}, ${a.idemKey},
            ${a.at})
    returning id, unit_id, answers, correct, total, created_at`;
  return rows[0] as AttemptRow;
}

/** Records the completion once; a later call for the same (user, unit) changes nothing. */
export async function complete(
  tx: TransactionSql,
  c: { tenantId: string; userId: string; unitId: string; attemptId: string; at: Date },
): Promise<boolean> {
  const rows = await tx`
    insert into unit_completions (tenant_id, user_id, unit_id, attempt_id, completed_at)
    values (${c.tenantId}, ${c.userId}, ${c.unitId}, ${c.attemptId}, ${c.at})
    on conflict (user_id, unit_id) do nothing
    returning unit_id`;
  return rows.length === 1;
}

export async function isCompleted(
  tx: TransactionSql,
  userId: string,
  unitId: string,
): Promise<CompletionRow | undefined> {
  const [row] = await tx<CompletionRow[]>`
    select unit_id, completed_at from unit_completions
    where user_id = ${userId} and unit_id = ${unitId}`;
  return row;
}
