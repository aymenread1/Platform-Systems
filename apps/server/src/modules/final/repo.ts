import type { TransactionSql } from 'postgres';

// Final attempts, resets and certificates (016_final_certificates.sql). Every function runs inside
// the caller's tenant transaction (inTenant): RLS limits rows to the session's bank, and each
// query also filters by the user, so another user's or bank's row is simply not found.

/** Serialises start, submit and reset for one trainee until the transaction ends. */
export async function lockUser(tx: TransactionSql, userId: string): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended(${`final:${userId}`}, 0))`;
}

/**
 * Units the trainee completed, published or archived since (FR-18/FR-19 eligibility): archiving a
 * unit (T-23) never takes back a completion, so a certificate earned stays earned. The home and
 * report completion % stay «completed published units ÷ published units» (progress through the
 * current course). O(c) index probes.
 */
export async function completedUnits(tx: TransactionSql, userId: string): Promise<number> {
  const [row] = await tx<Array<{ n: number }>>`
    select count(*)::int as n from unit_completions c
    where c.user_id = ${userId}
      and exists (select 1 from content_released r where r.id = c.unit_id and r.kind = 'unit')`;
  return (row as { n: number }).n; // count(*) always returns one row
}

export interface AttemptRow {
  id: string;
  question_ids: string[];
  question_versions: number[];
  started_at: Date;
  deadline_at: Date;
  submitted_at: Date | null;
  score: string | null;
  level: string | null;
}

const COLUMNS = `id, question_ids, question_versions, started_at, deadline_at, submitted_at,
                 score::text as score, level`;

/** The user's attempts, oldest first (A-03 keeps this list short: 3 per reset). */
export function attemptsOf(tx: TransactionSql, userId: string): Promise<AttemptRow[]> {
  return tx<AttemptRow[]>`
    select ${tx.unsafe(COLUMNS)} from final_attempts
    where user_id = ${userId} order by started_at, id`;
}

export async function attemptOf(
  tx: TransactionSql,
  userId: string,
  attemptId: string,
): Promise<AttemptRow | undefined> {
  const [row] = await tx<AttemptRow[]>`
    select ${tx.unsafe(COLUMNS)} from final_attempts
    where id = ${attemptId} and user_id = ${userId}`;
  return row;
}

/** When the user's attempts were last reset by a bank admin, or null. */
export async function lastReset(tx: TransactionSql, userId: string): Promise<Date | null> {
  const [row] = await tx<Array<{ at: Date | null }>>`
    select max(created_at) as at from final_resets where user_id = ${userId}`;
  return (row as { at: Date | null }).at; // max() always returns one row
}

export interface PoolRow {
  id: string;
  version: number;
  level: string;
}

/** Every published final question with its level (the draw pool, ≥ 60 by A-03). */
export function finalPool(tx: TransactionSql): Promise<PoolRow[]> {
  return tx<PoolRow[]>`
    select id, version, body->>'level' as level from content_published
    where kind = 'final_q' order by id`;
}

export interface QuestionRow {
  id: string;
  version: number;
  body: unknown;
}

/** The exact (id, version) pairs drawn, published or archived since. O(n) index probes. */
export function questionsAt(
  tx: TransactionSql,
  ids: readonly string[],
  versions: readonly number[],
): Promise<QuestionRow[]> {
  return tx<QuestionRow[]>`
    select r.id, r.version, r.body
    from unnest(${ids as string[]}::uuid[], ${versions as number[]}::int[]) as p(id, version)
    join content_released r on r.id = p.id and r.version = p.version and r.kind = 'final_q'`;
}

export async function insertAttempt(
  tx: TransactionSql,
  a: {
    tenantId: string;
    userId: string;
    ids: string[];
    versions: number[];
    at: Date;
    deadline: Date;
  },
): Promise<AttemptRow> {
  const rows = await tx<AttemptRow[]>`
    insert into final_attempts (tenant_id, user_id, question_ids, question_versions, started_at,
                                deadline_at)
    values (${a.tenantId}, ${a.userId}, ${a.ids}::uuid[], ${a.versions}::int[], ${a.at},
            ${a.deadline})
    returning ${tx.unsafe(COLUMNS)}`;
  return rows[0] as AttemptRow;
}

/** Stores the graded submission; the trigger refuses a second one. */
export async function submitAttempt(
  tx: TransactionSql,
  s: { id: string; answers: Array<number | null>; score: number; level: string; at: Date },
): Promise<AttemptRow> {
  const rows = await tx<AttemptRow[]>`
    update final_attempts
    set submitted_at = ${s.at}, score = ${String(s.score)}::numeric, level = ${s.level},
        answers = ${s.answers as number[]}::smallint[]
    where id = ${s.id}
    returning ${tx.unsafe(COLUMNS)}`;
  return rows[0] as AttemptRow;
}

export async function insertReset(
  tx: TransactionSql,
  r: { tenantId: string; userId: string; actorId: string; at: Date },
): Promise<void> {
  await tx`insert into final_resets (tenant_id, user_id, actor_id, created_at)
           values (${r.tenantId}, ${r.userId}, ${r.actorId}, ${r.at})`;
}
