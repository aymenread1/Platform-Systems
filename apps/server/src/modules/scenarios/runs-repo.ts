import type { Grade } from '@beh/shared';
import type { TransactionSql } from 'postgres';

// Runs and their frozen picks (010_scenario_runs.sql). Every function runs inside the caller's
// tenant transaction (inTenant): RLS limits rows to the session's bank, and each query also
// filters by the session user, so another user's or bank's run is simply not found.

export interface RunStep {
  stepId: string;
  version: number;
}

export interface RunRow {
  id: string;
  scenario_version: number;
  steps: RunStep[];
  status: 'open' | 'abandoned' | 'submitted';
}

/** Abandons the user's open run of the scenario, if any (at most one open run per pair). */
export async function abandonOpen(tx: TransactionSql, userId: string, scenarioId: string) {
  await tx`update scenario_runs set status = 'abandoned'
           where user_id = ${userId} and scenario_id = ${scenarioId} and status = 'open'`;
}

export async function insertRun(
  tx: TransactionSql,
  r: {
    tenantId: string;
    userId: string;
    scenarioId: string;
    scenarioVersion: number;
    steps: RunStep[];
    at: Date;
  },
): Promise<string> {
  const rows = await tx<Array<{ id: string }>>`
    insert into scenario_runs (tenant_id, user_id, scenario_id, scenario_version, steps, created_at)
    values (${r.tenantId}, ${r.userId}, ${r.scenarioId}, ${r.scenarioVersion},
            ${JSON.stringify(r.steps)}::text::jsonb, ${r.at})
    returning id`;
  return (rows[0] as { id: string }).id;
}

/**
 * The user's run of the scenario, locked until the transaction ends so that checks and the
 * submission of one run are serialised (one frozen pick per step even under concurrency).
 */
export async function lockRun(
  tx: TransactionSql,
  runId: string,
  userId: string,
  scenarioId: string,
): Promise<RunRow | undefined> {
  const [row] = await tx<RunRow[]>`
    select id, scenario_version, steps, status from scenario_runs
    where id = ${runId} and user_id = ${userId} and scenario_id = ${scenarioId}
    for update`;
  return row;
}

export interface PickRow {
  step_id: string;
  step_version: number;
  option_id: string;
  grade: Grade;
}

export function picksOf(tx: TransactionSql, runId: string): Promise<PickRow[]> {
  return tx<PickRow[]>`
    select step_id, step_version, option_id, grade from scenario_run_picks
    where run_id = ${runId}`;
}

/** Freezes the pick of one step; the primary key refuses a second pick for the step. */
export async function insertPick(
  tx: TransactionSql,
  p: {
    tenantId: string;
    runId: string;
    stepId: string;
    version: number;
    optionId: string;
    grade: Grade;
    at: Date;
  },
): Promise<void> {
  await tx`
    insert into scenario_run_picks (tenant_id, run_id, step_id, step_version, option_id, grade,
                                    created_at)
    values (${p.tenantId}, ${p.runId}, ${p.stepId}, ${p.version}, ${p.optionId}, ${p.grade},
            ${p.at})`;
}

export async function submitRun(tx: TransactionSql, runId: string): Promise<void> {
  await tx`update scenario_runs set status = 'submitted' where id = ${runId}`;
}
