import type { Grade } from '@beh/shared';
import type { TransactionSql } from 'postgres';

// Every function runs inside the caller's tenant transaction (inTenant): RLS limits attempts to
// the session's bank, and each query also filters by the session user. Scenarios and steps are
// global content read through content_published / content_released (no drafts).

export interface ContentRow {
  id: string;
  version: number;
  position: number;
  body: unknown;
}

export interface ScenarioRow extends ContentRow {
  step_count: number;
}

const LEVEL_RANK = `case s.body ->> 'level' when 'A2' then 1 when 'B1' then 2 when 'B2' then 3
                    else 4 end`;

/** The published scenarios by level (A2 → C1), then position, with their step counts. */
export function publishedScenarios(tx: TransactionSql): Promise<ScenarioRow[]> {
  return tx<ScenarioRow[]>`
    select s.id, s.version, s.position, s.body,
           (select count(*) from content_published st
            where st.kind = 'step' and st.parent_id = s.id)::int as step_count
    from content_published s
    where s.kind = 'scenario'
    order by ${tx.unsafe(LEVEL_RANK)}, s.position, s.id`;
}

/** One published scenario; undefined for an unknown id, a draft-only scenario or another kind. */
export async function publishedScenario(
  tx: TransactionSql,
  scenarioId: string,
): Promise<ScenarioRow | undefined> {
  const [row] = await tx<ScenarioRow[]>`
    select s.id, s.version, s.position, s.body,
           (select count(*) from content_published st
            where st.kind = 'step' and st.parent_id = s.id)::int as step_count
    from content_published s where s.kind = 'scenario' and s.id = ${scenarioId}`;
  return row;
}

/** Whether the scenario was ever released (published now or archived since). */
export async function releasedScenario(tx: TransactionSql, scenarioId: string): Promise<boolean> {
  const rows = await tx`
    select 1 from content_released where kind = 'scenario' and id = ${scenarioId} limit 1`;
  return rows.length === 1;
}

/** The scenario's published steps in order. O(n log n). */
export function stepsOf(tx: TransactionSql, scenarioId: string): Promise<ContentRow[]> {
  return tx<ContentRow[]>`
    select id, version, position, body from content_published
    where kind = 'step' and parent_id = ${scenarioId} order by position, id`;
}

/** Released (published or archived) step bodies of exact (id, version) pairs, for a replay. */
export function releasedSteps(
  tx: TransactionSql,
  pairs: ReadonlyArray<{ stepId: string; version: number }>,
): Promise<Array<{ id: string; version: number; body: unknown }>> {
  const ids = pairs.map((p) => p.stepId);
  const versions = pairs.map((p) => p.version);
  return tx<Array<{ id: string; version: number; body: unknown }>>`
    select r.id, r.version, r.body
    from unnest(${ids}::uuid[], ${versions}::int[]) as p(id, version)
    join content_released r on r.id = p.id and r.version = p.version and r.kind = 'step'`;
}

export interface ProgressRow {
  scenario_id: string;
  attempts: number;
  last_score: number;
  last_at: Date;
  best_score: number;
}

/**
 * Per scenario the user attempted: the number of attempts, the latest score (A-08's official one)
 * and the best. One pass over the user's attempts with the (tenant, user, scenario, created_at)
 * index. O(a log a).
 */
export function progressOf(tx: TransactionSql, userId: string): Promise<ProgressRow[]> {
  return tx<ProgressRow[]>`
    select distinct on (scenario_id) scenario_id,
      (count(*) over w)::int as attempts,
      score::int as last_score, created_at as last_at,
      (max(score) over w)::int as best_score
    from scenario_attempts where user_id = ${userId}
    window w as (partition by scenario_id)
    order by scenario_id, created_at desc, id desc`;
}

/** Serialises scenario submissions of one user until the transaction ends (idempotency). */
export async function lockUser(tx: TransactionSql, userId: string): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended(${`scenario:${userId}`}, 0))`;
}

export interface StoredPick {
  stepId: string;
  version: number;
  optionId: string;
  grade: Grade;
}

export interface AttemptRow {
  id: string;
  scenario_id: string;
  picks: StoredPick[];
  points: number;
  max_points: number;
  score: number;
  created_at: Date;
}

const COLUMNS = 'id, scenario_id, picks, points, max_points, score::int as score, created_at';

export async function findByKey(
  tx: TransactionSql,
  userId: string,
  idemKey: string,
): Promise<AttemptRow | undefined> {
  const [row] = await tx<AttemptRow[]>`
    select ${tx.unsafe(COLUMNS)} from scenario_attempts
    where user_id = ${userId} and idem_key = ${idemKey}`;
  return row;
}

export interface NewAttempt {
  tenantId: string;
  userId: string;
  scenarioId: string;
  scenarioVersion: number;
  picks: StoredPick[];
  points: number;
  maxPoints: number;
  score: number;
  idemKey: string;
  runId: string;
  at: Date;
}

export async function insertAttempt(tx: TransactionSql, a: NewAttempt): Promise<AttemptRow> {
  // INSERT … RETURNING yields exactly one row or throws.
  const rows = await tx<AttemptRow[]>`
    insert into scenario_attempts (tenant_id, user_id, scenario_id, scenario_version, picks,
                                   points, max_points, score, idem_key, run_id, created_at)
    values (${a.tenantId}, ${a.userId}, ${a.scenarioId}, ${a.scenarioVersion},
            ${JSON.stringify(a.picks)}::text::jsonb, ${a.points}, ${a.maxPoints}, ${a.score},
            ${a.idemKey}, ${a.runId}, ${a.at})
    returning ${tx.unsafe(COLUMNS)}`;
  return rows[0] as AttemptRow;
}
