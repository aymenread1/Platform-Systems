import {
  type Grade,
  LEVELS,
  SCENARIO_RUN_CLOSED,
  SCENARIO_STALE,
  type ScenarioDetail,
  type ScenarioList,
  type ScenarioResult,
  type ScenarioRun,
  type ScenarioSubmit,
  type ScenarioSummary,
  type StepResult,
  scenarioDetailSchema,
  scenarioListSchema,
  scenarioResultSchema,
  scenarioRunSchema,
  stepResultSchema,
} from '@beh/shared';
import { type ApiError, call, type FetchLike } from './api.ts';
import type { Outcome } from './auth.ts';
import { messages } from './i18n.ts';

const base = (id: string) => `/learn/scenarios/${encodeURIComponent(id)}`;

/** GET /learn/scenarios: by level, with the trainee's last (official) and best score. */
export const loadScenarios = (fetchImpl?: FetchLike): Promise<Outcome<ScenarioList>> =>
  call('/learn/scenarios', scenarioListSchema, {}, fetchImpl);

/** GET /learn/scenarios/:id: the steps and options, without grades or feedback. */
export const loadScenario = (id: string, fetchImpl?: FetchLike): Promise<Outcome<ScenarioDetail>> =>
  call(base(id), scenarioDetailSchema, {}, fetchImpl);

/** POST …/runs: a new run bound to the current step versions (any open run is abandoned). */
export const openRun = (scenarioId: string, fetchImpl?: FetchLike): Promise<Outcome<ScenarioRun>> =>
  call(`${base(scenarioId)}/runs`, scenarioRunSchema, { method: 'POST', body: {} }, fetchImpl);

/** POST …/runs/:runId/steps/:stepId/check: freezes the pick, then returns its grade and feedback. */
export const checkStep = (
  scenarioId: string,
  runId: string,
  stepId: string,
  optionId: string,
  fetchImpl?: FetchLike,
): Promise<Outcome<StepResult>> =>
  call(
    `${base(scenarioId)}/runs/${encodeURIComponent(runId)}/steps/${encodeURIComponent(stepId)}/check`,
    stepResultSchema,
    { method: 'POST', body: { optionId } },
    fetchImpl,
  );

/** POST …/attempts: grades the run's frozen picks on the server; retry-safe by idemKey. */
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

export interface Play {
  run: ScenarioRun;
  idemKey: string;
  /** Feedback of each checked step, in order. */
  feedback: StepResult[];
}

export const startPlay = (run: ScenarioRun, idemKey: string): Play => ({
  run,
  idemKey,
  feedback: [],
});

/** The index of the step to answer next (= number of checked steps). */
export const stepIndex = (play: Play) => play.feedback.length;

/** Records the server's result for the current step. O(n). */
export const record = (play: Play, r: StepResult): Play => ({
  ...play,
  feedback: [...play.feedback, r],
});

/** The submission once every step is checked; null before. */
export function submitBody(play: Play): ScenarioSubmit | null {
  if (play.feedback.length !== play.run.steps.length) return null;
  return { idemKey: play.idemKey, runId: play.run.runId };
}

const SIM = messages(
  {
    good: 'ممتاز',
    fair: 'مقبول',
    poor: 'يحتاج تحسين',
    verdictHigh: 'أداء ممتاز على الكاونتر.',
    verdictMid: 'أداء جيد؛ راجع الردود المقبولة لتصبح ممتازة.',
    verdictLow: 'أعد المحاولة بعد مراجعة عبارات الوحدة المرتبطة.',
    stale: 'تم تحديث هذا الموقف. ابدأه من جديد.',
    runClosed: 'انتهت هذه المحاولة أو بدأت محاولة أحدث. ابدأ الموقف من جديد.',
    conflict: 'تعذّر حفظ الموقف. ابدأه من جديد.',
    notFound: 'لم يعد هذا الموقف متاحًا.',
    invalid: 'الاختيار غير صالح. ابدأ الموقف من جديد.',
    network: 'تعذّر الاتصال بالخادم. اختياراتك محفوظة، أعد المحاولة.',
    other: 'حدث خطأ غير متوقع. أعد المحاولة بعد قليل.',
  },
  {
    good: 'Excellent',
    fair: 'Acceptable',
    poor: 'Needs improvement',
    verdictHigh: 'Excellent performance at the counter.',
    verdictMid: 'Good performance; review the acceptable replies to make them excellent.',
    verdictLow: 'Try again after reviewing the phrases of the related unit.',
    stale: 'This scenario has been updated. Start it again.',
    runClosed: 'This attempt has ended or a newer one has started. Start the scenario again.',
    conflict: 'The scenario could not be saved. Start it again.',
    notFound: 'This scenario is no longer available.',
    invalid: 'Invalid choice. Start the scenario again.',
    network: 'Could not reach the server. Your choices are saved; try again.',
    other: 'Something went wrong. Try again shortly.',
  },
);

/** Grade labels, read in the current language on each access. */
export const GRADE_TEXT: Readonly<Record<Grade, string>> = {
  get 2() {
    return SIM.good;
  },
  get 1() {
    return SIM.fair;
  },
  get 0() {
    return SIM.poor;
  },
};
export const GRADE_CLASS: Readonly<Record<Grade, string>> = {
  2: 'p-good',
  1: 'p-warn',
  0: 'p-bad',
};

/** The line under the score (the prototype's thresholds). */
export function verdict(percent: number): string {
  if (percent >= 85) return SIM.verdictHigh;
  if (percent >= 60) return SIM.verdictMid;
  return SIM.verdictLow;
}

/** What to tell the trainee after a failed check or submission, and whether to reload. */
export function simError(error: ApiError): { text: string; reload: boolean } {
  switch (error.kind) {
    case 'conflict':
      if (error.type === SCENARIO_STALE) return { text: SIM.stale, reload: true };
      if (error.type === SCENARIO_RUN_CLOSED) return { text: SIM.runClosed, reload: true };
      return { text: SIM.conflict, reload: true };
    case 'notFound':
      return { text: SIM.notFound, reload: true };
    case 'invalid':
      return { text: SIM.invalid, reload: true };
    case 'network':
      return { text: SIM.network, reload: false };
    default:
      return { text: SIM.other, reload: false };
  }
}
