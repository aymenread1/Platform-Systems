import {
  type ContentBody,
  FEEDBACK_UNAVAILABLE,
  gradeRun,
  parseContentBody,
  type ScenarioResult,
  type ScenarioRun,
  type ScenarioSubmit,
  type StepResult,
  scenarioResultSchema,
  toPublic,
} from '@beh/shared';
import type { TransactionSql } from 'postgres';
import * as repo from './repo.ts';
import * as runs from './runs-repo.ts';
import { loadSteps } from './service.ts';

// FR-11 runs (010_scenario_runs.sql): the prototype's per-step feedback, bound to a run on the
// server. A check freezes the step's pick before revealing its grade, so probing a second option
// is refused, and the submission grades exactly the frozen picks (CLAUDE.md rule 5).

export interface Who {
  tenantId: string;
  userId: string;
}

type Bodies = Map<string, ContentBody<'step'>>;

/** The step bodies at the exact versions given (released versions only); missing ones absent. */
async function pinnedBodies(tx: TransactionSql, steps: readonly runs.RunStep[]): Promise<Bodies> {
  const rows = await repo.releasedSteps(tx, steps);
  return new Map(rows.map((r) => [r.id, parseContentBody('step', r.body)]));
}

/** The Arabic feedback of an option, or a fixed notice when its version is gone (never a 500). */
function feedbackOf(bodies: Bodies, stepId: string, optionId: string): string {
  const o = bodies.get(stepId)?.options.find((x) => x.id === optionId);
  return o?.feedback_ar ?? FEEDBACK_UNAVAILABLE;
}

/**
 * POST runs: a new open run bound to the published step versions; the user's open run of the
 * scenario (if any) is abandoned. Under the per-user lock, so two starts never race. O(n).
 */
export async function start(
  tx: TransactionSql,
  who: Who,
  scenarioId: string,
  now: Date,
): Promise<ScenarioRun | 'notFound'> {
  const scenario = await repo.publishedScenario(tx, scenarioId);
  const steps = scenario ? await loadSteps(tx, scenarioId) : [];
  if (!scenario || steps.length === 0) return 'notFound';
  await repo.lockUser(tx, who.userId);
  await runs.abandonOpen(tx, who.userId, scenarioId);
  const runId = await runs.insertRun(tx, {
    ...who,
    scenarioId,
    scenarioVersion: scenario.version,
    steps: steps.map((s) => ({ stepId: s.id, version: s.version })),
    at: now,
  });
  const pub = steps.map((s) => ({ id: s.id, version: s.version, ...toPublic('step', s.body) }));
  return { runId, scenarioId, steps: pub };
}

export type CheckOutcome = StepResult | 'notFound' | 'closed' | 'frozen' | 'stale' | 'invalid';

export interface CheckIds {
  scenarioId: string;
  runId: string;
  stepId: string;
}

/**
 * POST check: freezes the pick of one step of the user's open run, then reveals that option's
 * grade and feedback. The run row is locked, so concurrent checks of a run serialise: the first
 * freezes, the same option again gets the frozen result, any other option 'frozen' (409).
 * 404 unknown run (or another user's or bank's) or step not in the run · 409 closed run or pinned
 * version gone ('stale') · 422 option not in the step. O(n).
 */
export async function check(
  tx: TransactionSql,
  who: Who,
  ids: CheckIds,
  optionId: string,
  now: Date,
): Promise<CheckOutcome> {
  const run = await runs.lockRun(tx, ids.runId, who.userId, ids.scenarioId);
  const pinned = run?.steps.find((s) => s.stepId === ids.stepId);
  if (!run || !pinned) return 'notFound';
  if (run.status !== 'open') return 'closed';
  const body = (await pinnedBodies(tx, [pinned])).get(pinned.stepId);
  if (!body) return 'stale';
  const frozen = (await runs.picksOf(tx, run.id)).find((p) => p.step_id === pinned.stepId);
  if (frozen && frozen.option_id !== optionId) return 'frozen';
  const o = body.options.find((x) => x.id === optionId);
  if (!o) return 'invalid';
  if (!frozen) {
    await runs.insertPick(tx, {
      tenantId: who.tenantId,
      runId: run.id,
      stepId: pinned.stepId,
      version: pinned.version,
      optionId,
      grade: o.grade,
      at: now,
    });
  }
  return { stepId: pinned.stepId, optionId, grade: o.grade, feedback_ar: o.feedback_ar };
}

export type SubmitOutcome =
  | { kind: 'created'; result: ScenarioResult }
  | { kind: 'replayed'; result: ScenarioResult }
  | { kind: 'invalid' }
  | { kind: 'stale' }
  | { kind: 'closed' }
  | { kind: 'notFound' };

const toResult = (row: repo.AttemptRow, steps: StepResult[]) =>
  scenarioResultSchema.parse({
    id: row.id,
    scenarioId: row.scenario_id,
    points: row.points,
    maxPoints: row.max_points,
    percent: row.score,
    steps,
    at: row.created_at.toISOString(),
  });

/** Replay: the stored attempt, feedback re-read from the versions graded (or a notice). */
async function replay(tx: TransactionSql, row: repo.AttemptRow): Promise<ScenarioResult> {
  const bodies = await pinnedBodies(tx, row.picks);
  const steps = row.picks.map((p) => ({
    stepId: p.stepId,
    optionId: p.optionId,
    grade: p.grade,
    feedback_ar: feedbackOf(bodies, p.stepId, p.optionId),
  }));
  return toResult(row, steps);
}

/** The locked open run with every step checked and readable, or why it cannot be graded. */
async function gradable(tx: TransactionSql, who: Who, scenarioId: string, runId: string) {
  const run = await runs.lockRun(tx, runId, who.userId, scenarioId);
  if (!run) return 'notFound' as const;
  if (run.status !== 'open') return 'closed' as const;
  const picks = await runs.picksOf(tx, run.id);
  if (picks.length !== run.steps.length) return 'invalid' as const;
  const bodies = await pinnedBodies(tx, run.steps);
  if (bodies.size !== run.steps.length) return 'stale' as const;
  const steps = run.steps.map((s) => ({
    id: s.stepId,
    options: (bodies.get(s.stepId) as ContentBody<'step'>).options,
  }));
  return { run, steps, picks: new Map(picks.map((p) => [p.step_id, p.option_id])) };
}

/**
 * POST attempts: grades the run's frozen picks and stores the attempt. Under the per-user lock a
 * known idemKey returns the stored attempt (another scenario → 'invalid'). 404 unknown run · 409
 * closed run · 422 a step not yet checked. Every attempt is kept; the latest is official (A-08).
 */
export async function submit(
  tx: TransactionSql,
  who: Who,
  scenarioId: string,
  body: ScenarioSubmit,
  now: Date,
): Promise<SubmitOutcome> {
  // Released, not only published: a run of a scenario archived since it started is still graded
  // from its pinned step versions (T-23); a new run needs it published (start).
  if (!(await repo.releasedScenario(tx, scenarioId))) return { kind: 'notFound' };
  await repo.lockUser(tx, who.userId);
  const existing = await repo.findByKey(tx, who.userId, body.idemKey);
  if (existing) {
    if (existing.scenario_id !== scenarioId) return { kind: 'invalid' };
    return { kind: 'replayed', result: await replay(tx, existing) };
  }
  const g = await gradable(tx, who, scenarioId, body.runId);
  if (typeof g === 'string') return { kind: g };
  const graded = gradeRun(g.steps, g.picks);
  const stored = await repo.insertAttempt(tx, {
    ...who,
    scenarioId,
    scenarioVersion: g.run.scenario_version,
    picks: graded.steps.map((r, i) => ({
      stepId: r.stepId,
      version: (g.run.steps[i] as runs.RunStep).version,
      optionId: r.optionId,
      grade: r.grade,
    })),
    points: graded.points,
    maxPoints: graded.maxPoints,
    score: graded.percent,
    idemKey: body.idemKey,
    runId: g.run.id,
    at: now,
  });
  await runs.submitRun(tx, g.run.id);
  return { kind: 'created', result: toResult(stored, graded.steps) };
}
