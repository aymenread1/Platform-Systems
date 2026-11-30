import { z } from 'zod';
import { scenarioSchema } from './content.ts';
import { placementScore } from './placement.ts';

/**
 * T-11 / FR-11: the counter simulator. Every grade and Arabic feedback stays on the server; the
 * browser learns the grade of an option only after choosing it (one option per check), and the
 * score of a run is computed on the server (A-08).
 */

/** Upper bound on steps per scenario (and so on picks per submission). */
export const SCENARIO_MAX_STEPS = 20;

export type Grade = 0 | 1 | 2;

/**
 * A-08: percent = points ÷ (2 × steps) × 100, rounded half up like the placement score:
 * ⌊100p / 2n + ½⌋ = ⌊(100p + n) / 2n⌋ in exact integer arithmetic (so 12.5 → 13, 37.5 → 38).
 * Throws RangeError for steps < 1 or points outside [0, 2n] (programming errors). O(1).
 */
export function scenarioPercent(points: number, steps: number): number {
  if (!Number.isSafeInteger(steps) || steps < 1) throw new RangeError('steps must be ≥ 1');
  return placementScore(points, 2 * steps);
}

export interface KeyStep {
  id: string;
  options: ReadonlyArray<{ id: string; grade: Grade; feedback_ar: string }>;
}

export interface StepResult {
  stepId: string;
  optionId: string;
  grade: Grade;
  feedback_ar: string;
}

/**
 * Grades a complete run (validated by the caller: one existing option per step). O(n · options).
 */
export function gradeRun(
  steps: readonly KeyStep[],
  picks: ReadonlyMap<string, string>,
): { points: number; maxPoints: number; percent: number; steps: StepResult[] } {
  let points = 0;
  const out: StepResult[] = [];
  for (const s of steps) {
    const optionId = picks.get(s.id);
    const o = s.options.find((x) => x.id === optionId);
    if (!o) throw new RangeError(`step ${s.id} has no valid pick`);
    points += o.grade;
    out.push({ stepId: s.id, optionId: o.id, grade: o.grade, feedback_ar: o.feedback_ar });
  }
  return {
    points,
    maxPoints: 2 * steps.length,
    percent: scenarioPercent(points, steps.length),
    steps: out,
  };
}

// ---- API shapes ---------------------------------------------------------------------------------

const gradeSchema = z.union([z.literal(0), z.literal(1), z.literal(2)]);
const percentSchema = z.int().min(0).max(100);

/**
 * POST /api/v1/learn/scenarios/:id/attempts body: the run to grade. The picks are the ones frozen
 * by the run's checks on the server; the client cannot send picks of its own.
 */
export const scenarioSubmitSchema = z.strictObject({ idemKey: z.uuid(), runId: z.uuid() });
export type ScenarioSubmit = z.infer<typeof scenarioSubmitSchema>;

/** POST /api/v1/learn/scenarios/:id/runs/:runId/steps/:stepId/check body. */
export const stepCheckSchema = z.strictObject({ optionId: z.uuid() });
export type StepCheck = z.infer<typeof stepCheckSchema>;

/** The grade and feedback of the one chosen option. */
export const stepResultSchema = z.strictObject({
  stepId: z.uuid(),
  optionId: z.uuid(),
  grade: gradeSchema,
  feedback_ar: z.string().min(1).max(300),
});

export const scenarioSummarySchema = z.strictObject({
  id: z.uuid(),
  version: z.int().min(1),
  position: z.int().min(1),
  ...scenarioSchema.shape,
  stepCount: z.int().min(0).max(SCENARIO_MAX_STEPS),
  attempts: z.int().min(0),
  best: percentSchema.nullable(),
  /** A-08: the latest attempt is the official result. */
  last: z.strictObject({ percent: percentSchema, at: z.iso.datetime() }).nullable(),
});
export type ScenarioSummary = z.infer<typeof scenarioSummarySchema>;

/** GET list, ordered by level (A2 → C1) and then course position. */
export const scenarioListSchema = z.strictObject({ scenarios: z.array(scenarioSummarySchema) });
export type ScenarioList = z.infer<typeof scenarioListSchema>;

/** A step as the browser sees it before choosing: options without grades or feedback. */
export const scenarioPublicStepSchema = z.strictObject({
  id: z.uuid(),
  version: z.int().min(1),
  prompt: z.string().min(1).max(500),
  options: z
    .array(z.strictObject({ id: z.uuid(), text: z.string().min(1).max(300) }))
    .min(2)
    .max(6),
});
export type ScenarioPublicStep = z.infer<typeof scenarioPublicStepSchema>;

/** POST /api/v1/learn/scenarios/:id/runs: a new open run and the step versions it is bound to. */
export const scenarioRunSchema = z.strictObject({
  runId: z.uuid(),
  scenarioId: z.uuid(),
  steps: z.array(scenarioPublicStepSchema).min(1).max(SCENARIO_MAX_STEPS),
});
export type ScenarioRun = z.infer<typeof scenarioRunSchema>;

export const scenarioDetailSchema = scenarioSummarySchema.extend({
  steps: z.array(scenarioPublicStepSchema).max(SCENARIO_MAX_STEPS),
});
export type ScenarioDetail = z.infer<typeof scenarioDetailSchema>;

/** The graded run: every step's chosen option with its grade and feedback, and the score. */
export const scenarioResultSchema = z.strictObject({
  id: z.uuid(),
  scenarioId: z.uuid(),
  points: z
    .int()
    .min(0)
    .max(2 * SCENARIO_MAX_STEPS),
  maxPoints: z
    .int()
    .min(2)
    .max(2 * SCENARIO_MAX_STEPS),
  percent: percentSchema,
  steps: z.array(stepResultSchema).min(1).max(SCENARIO_MAX_STEPS),
  at: z.iso.datetime(),
});
export type ScenarioResult = z.infer<typeof scenarioResultSchema>;

/** Problem type of a 409: a step was republished after the scenario was loaded. */
export const SCENARIO_STALE = 'urn:beh:problem:scenario-stale';

/** Problem type of a 409: the step already has a different frozen pick in this run. */
export const SCENARIO_PICK_FROZEN = 'urn:beh:problem:scenario-pick-frozen';

/** Problem type of a 409: the run was submitted or abandoned (a newer run was started). */
export const SCENARIO_RUN_CLOSED = 'urn:beh:problem:scenario-run-closed';

/** Shown on a replay whose step version is no longer readable (never a 500). */
export const FEEDBACK_UNAVAILABLE = 'التعليق غير متاح لهذه النسخة من الموقف.';
