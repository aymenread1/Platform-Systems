import {
  type ContentBody,
  gradeRun,
  parseContentBody,
  type ScenarioDetail,
  type ScenarioList,
  type ScenarioResult,
  type ScenarioSubmit,
  type ScenarioSummary,
  type StepCheck,
  type StepResult,
  scenarioResultSchema,
  toPublic,
} from '@beh/shared';
import type { TransactionSql } from 'postgres';
import * as repo from './repo.ts';

interface Step {
  id: string;
  version: number;
  body: ContentBody<'step'>;
}

/** The scenario's published steps with their full (private) bodies, validated. O(n). */
async function loadSteps(tx: TransactionSql, scenarioId: string): Promise<Step[]> {
  return (await repo.stepsOf(tx, scenarioId)).map((r) => ({
    id: r.id,
    version: r.version,
    body: parseContentBody('step', r.body),
  }));
}

type Progress = Pick<ScenarioSummary, 'attempts' | 'best' | 'last'>;
const NO_PROGRESS: Progress = { attempts: 0, best: null, last: null };

async function progressByScenario(tx: TransactionSql, userId: string) {
  const out = new Map<string, Progress>();
  for (const p of await repo.progressOf(tx, userId)) {
    out.set(p.scenario_id, {
      attempts: p.attempts,
      best: p.best_score,
      last: { percent: p.last_score, at: p.last_at.toISOString() },
    });
  }
  return out;
}

function summary(row: repo.ScenarioRow, progress: Progress | undefined): ScenarioSummary {
  return {
    id: row.id,
    version: row.version,
    position: row.position,
    ...parseContentBody('scenario', row.body),
    stepCount: row.step_count,
    ...(progress ?? NO_PROGRESS),
  };
}

/** GET list: every published scenario by level with the trainee's own progress. O(s + a). */
export async function list(tx: TransactionSql, userId: string): Promise<ScenarioList> {
  const progress = await progressByScenario(tx, userId);
  const rows = await repo.publishedScenarios(tx);
  return { scenarios: rows.map((s) => summary(s, progress.get(s.id))) };
}

/** GET one: the scenario and its steps without grades or feedback; undefined when unpublished. */
export async function detail(
  tx: TransactionSql,
  userId: string,
  scenarioId: string,
): Promise<ScenarioDetail | undefined> {
  const row = await repo.publishedScenario(tx, scenarioId);
  if (!row) return undefined;
  const progress = await progressByScenario(tx, userId);
  const steps = (await loadSteps(tx, scenarioId)).map((s) => ({
    id: s.id,
    version: s.version,
    ...toPublic('step', s.body),
  }));
  return { ...summary(row, progress.get(scenarioId)), steps };
}

export type CheckOutcome = StepResult | 'notFound' | 'stale' | 'invalid';

/**
 * POST check: the grade and Arabic feedback of the one chosen option of one step (the immediate
 * per-step feedback of the prototype). Stateless and read-only; reveals only the option chosen.
 * 404 unless the step is a published step of the published scenario · 409 the step changed since
 * it was loaded · 422 the option is not one of the step's. O(n).
 */
export async function check(
  tx: TransactionSql,
  scenarioId: string,
  stepId: string,
  body: StepCheck,
): Promise<CheckOutcome> {
  if (!(await repo.publishedScenario(tx, scenarioId))) return 'notFound';
  const step = (await loadSteps(tx, scenarioId)).find((s) => s.id === stepId);
  if (!step) return 'notFound';
  if (step.version !== body.version) return 'stale';
  const o = step.body.options.find((x) => x.id === body.optionId);
  if (!o) return 'invalid';
  return { stepId, optionId: o.id, grade: o.grade, feedback_ar: o.feedback_ar };
}

/**
 * Checks a run against the scenario's published steps: exactly one pick per step, each option one
 * of that step's. A step picked at another version means the scenario changed after loading
 * ('stale'). O(n · options).
 */
export function checkRun(
  steps: readonly Step[],
  picks: ScenarioSubmit['picks'],
): Map<string, string> | 'invalid' | 'stale' {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const out = new Map<string, string>();
  let stale = false;
  for (const p of picks) {
    const s = byId.get(p.stepId);
    if (!s || out.has(p.stepId)) return 'invalid';
    if (p.version !== s.version) stale = true;
    else if (!s.body.options.some((o) => o.id === p.optionId)) return 'invalid';
    out.set(p.stepId, p.optionId);
  }
  if (out.size !== steps.length) return 'invalid';
  return stale ? 'stale' : out;
}

export type SubmitOutcome =
  | { kind: 'created'; result: ScenarioResult }
  | { kind: 'replayed'; result: ScenarioResult }
  | { kind: 'invalid' }
  | { kind: 'stale' }
  | { kind: 'notFound' };

export interface Submitter {
  tenantId: string;
  userId: string;
}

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

/** Replay: the stored attempt, its feedback re-read from the exact step versions graded. */
async function replay(tx: TransactionSql, row: repo.AttemptRow): Promise<ScenarioResult> {
  // Stored picks name released (immutable) versions and options of them, so every lookup hits.
  const feedback = new Map<string, string>();
  for (const r of await repo.releasedSteps(tx, row.picks)) {
    for (const o of parseContentBody('step', r.body).options) {
      feedback.set(`${r.id}@${r.version}/${o.id}`, o.feedback_ar);
    }
  }
  const steps = row.picks.map((p) => ({
    stepId: p.stepId,
    optionId: p.optionId,
    grade: p.grade,
    feedback_ar: feedback.get(`${p.stepId}@${p.version}/${p.optionId}`) as string,
  }));
  return toResult(row, steps);
}

/**
 * POST attempts: grades and stores one run. Under a per-user lock: a known idempotency key returns
 * the stored attempt (for the same scenario; another scenario → 'invalid'); otherwise the run is
 * validated and graded against the published steps and stored (A-08: every attempt kept, the
 * latest is official). O(n · options).
 */
export async function submit(
  tx: TransactionSql,
  who: Submitter,
  scenarioId: string,
  body: ScenarioSubmit,
  now: Date,
): Promise<SubmitOutcome> {
  const scenario = await repo.publishedScenario(tx, scenarioId);
  if (!scenario) return { kind: 'notFound' };
  await repo.lockUser(tx, who.userId);
  const existing = await repo.findByKey(tx, who.userId, body.idemKey);
  if (existing) {
    if (existing.scenario_id !== scenarioId) return { kind: 'invalid' };
    return { kind: 'replayed', result: await replay(tx, existing) };
  }
  const steps = await loadSteps(tx, scenarioId);
  const picks = checkRun(steps, body.picks);
  if (typeof picks === 'string') return { kind: picks };
  const graded = gradeRun(
    steps.map((s) => ({ id: s.id, options: s.body.options })),
    picks,
  );
  const stored = await repo.insertAttempt(tx, {
    ...who,
    scenarioId,
    scenarioVersion: scenario.version,
    picks: graded.steps.map((r, i) => ({
      stepId: r.stepId,
      version: (steps[i] as Step).version,
      optionId: r.optionId,
      grade: r.grade,
    })),
    points: graded.points,
    maxPoints: graded.maxPoints,
    score: graded.percent,
    idemKey: body.idemKey,
    at: now,
  });
  return { kind: 'created', result: toResult(stored, graded.steps) };
}
