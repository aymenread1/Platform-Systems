import {
  type Grade,
  LEVELS,
  SCENARIO_STALE,
  type ScenarioDetail,
  type ScenarioList,
  type ScenarioResult,
  type ScenarioSubmit,
  type ScenarioSummary,
  type StepCheck,
  type StepResult,
  scenarioDetailSchema,
  scenarioListSchema,
  scenarioResultSchema,
  stepResultSchema,
} from '@beh/shared';
import { type ApiError, call, type FetchLike } from './api.ts';
import type { Outcome } from './auth.ts';

const base = (id: string) => `/learn/scenarios/${encodeURIComponent(id)}`;

/** GET /learn/scenarios: by level, with the trainee's last (official) and best score. */
export const loadScenarios = (fetchImpl?: FetchLike): Promise<Outcome<ScenarioList>> =>
  call('/learn/scenarios', scenarioListSchema, {}, fetchImpl);

/** GET /learn/scenarios/:id: the steps and options, without grades or feedback. */
export const loadScenario = (id: string, fetchImpl?: FetchLike): Promise<Outcome<ScenarioDetail>> =>
  call(base(id), scenarioDetailSchema, {}, fetchImpl);

/** POST …/steps/:stepId/check: the grade and feedback of the one option chosen. */
export const checkStep = (
  scenarioId: string,
  stepId: string,
  body: StepCheck,
  fetchImpl?: FetchLike,
): Promise<Outcome<StepResult>> =>
  call(
    `${base(scenarioId)}/steps/${encodeURIComponent(stepId)}/check`,
    stepResultSchema,
    { method: 'POST', body },
    fetchImpl,
  );

/** POST …/attempts: the whole run, graded and stored on the server; retry-safe by idemKey. */
export const sendRun = (
  scenarioId: string,
  body: ScenarioSubmit,
  fetchImpl?: FetchLike,
): Promise<Outcome<ScenarioResult>> =>
  call(`${base(scenarioId)}/attempts`, scenarioResultSchema, { method: 'POST', body }, fetchImpl);

/** Scenarios grouped by level in A2 → C1 order, empty levels left out. O(n). */
export function byLevel(list: readonly ScenarioSummary[]) {
  return LEVELS.map((level) => ({
    level,
    scenarios: list.filter((s) => s.level === level),
  })).filter((g) => g.scenarios.length > 0);
}

// ---- A run, step by step (like the prototype) ---------------------------------------------------

export interface Run {
  idemKey: string;
  picks: ScenarioSubmit['picks'];
  /** Feedback of each answered step, in order. */
  feedback: StepResult[];
}

export const startRun = (idemKey: string): Run => ({ idemKey, picks: [], feedback: [] });

/** The index of the step to answer next (= number of answered steps). */
export const stepIndex = (run: Run) => run.feedback.length;

/** Records the checked pick of the current step. O(n). */
export function record(run: Run, step: ScenarioDetail['steps'][number], r: StepResult): Run {
  return {
    ...run,
    picks: [...run.picks, { stepId: step.id, version: step.version, optionId: r.optionId }],
    feedback: [...run.feedback, r],
  };
}

/** The submission once every step but the last has a pick, with the last one added. */
export function finalPayload(
  detail: ScenarioDetail,
  run: Run,
  optionId: string,
): ScenarioSubmit | null {
  const last = detail.steps[detail.steps.length - 1];
  if (!last || run.picks.length !== detail.steps.length - 1) return null;
  return {
    idemKey: run.idemKey,
    picks: [...run.picks, { stepId: last.id, version: last.version, optionId }],
  };
}

export const GRADE_TEXT: Readonly<Record<Grade, string>> = {
  2: 'ممتاز',
  1: 'مقبول',
  0: 'يحتاج تحسين',
};
export const GRADE_CLASS: Readonly<Record<Grade, string>> = {
  2: 'p-good',
  1: 'p-warn',
  0: 'p-bad',
};

/** The line under the score (the prototype's thresholds). */
export function verdict(percent: number): string {
  if (percent >= 85) return 'أداء ممتاز على الكاونتر.';
  if (percent >= 60) return 'أداء جيد؛ راجع الردود المقبولة لتصبح ممتازة.';
  return 'أعد المحاولة بعد مراجعة عبارات الوحدة المرتبطة.';
}

/** What to tell the trainee after a failed check or submission, and whether to reload. */
export function simError(error: ApiError): { text: string; reload: boolean } {
  switch (error.kind) {
    case 'conflict':
      if (error.type === SCENARIO_STALE) {
        return { text: 'تم تحديث هذا الموقف. ابدأه من جديد.', reload: true };
      }
      return { text: 'تعذّر حفظ الموقف. ابدأه من جديد.', reload: true };
    case 'notFound':
      return { text: 'لم يعد هذا الموقف متاحًا.', reload: true };
    case 'invalid':
      return { text: 'الاختيار غير صالح. ابدأ الموقف من جديد.', reload: true };
    case 'network':
      return { text: 'تعذّر الاتصال بالخادم. اختياراتك محفوظة، أعد المحاولة.', reload: false };
    default:
      return { text: 'حدث خطأ غير متوقع. أعد المحاولة بعد قليل.', reload: false };
  }
}
