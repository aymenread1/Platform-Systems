import { z } from 'zod';
import { phraseSchema, unitSchema } from './content.ts';
import { placementAnswerSchema } from './placement.ts';

/**
 * T-09 / FR-09: units and their short quizzes. Grading happens on the server; the right option of
 * a question reaches the browser only in the answer to a graded submission (the correction FR-09
 * asks for), never in a GET.
 */

/** Upper bound on quiz questions per unit (and so on answers per submission). */
export const UNIT_QUIZ_MAX = 20;

/**
 * SRS glossary «وحدة مكتملة»: every quiz question answered and at least ⌈⅔ × total⌉ right
 * (2 of 3, like the prototype). ⌈2n/3⌉ = ⌊(2n + 2) / 3⌋ in integer arithmetic. O(1).
 * Throws RangeError for a total < 1 (a programming error: an empty quiz cannot be submitted).
 */
export function completionThreshold(total: number): number {
  if (!Number.isSafeInteger(total) || total < 1) throw new RangeError('total must be ≥ 1');
  return Math.floor((2 * total + 2) / 3);
}

/** Whether `right` of `total` completes a unit. Throws RangeError for right outside [0, total]. */
export function passesQuiz(right: number, total: number): boolean {
  const need = completionThreshold(total);
  if (!Number.isSafeInteger(right) || right < 0 || right > total) {
    throw new RangeError('right must be in [0, total]');
  }
  return right >= need;
}

export interface QuizKeyQuestion {
  id: string;
  correct: number;
}

export interface Correction {
  questionId: string;
  chosen: number;
  rightIndex: number;
}

/**
 * Grades a complete sheet (validated by the caller: one answer per question). Every question
 * counts once, whatever its weight (FR-09 counts right answers). O(n).
 */
export function gradeQuiz(
  questions: readonly QuizKeyQuestion[],
  answers: ReadonlyMap<string, number>,
): { right: number; total: number; corrections: Correction[] } {
  let right = 0;
  const corrections: Correction[] = [];
  for (const q of questions) {
    const chosen = answers.get(q.id) ?? -1;
    if (chosen === q.correct) right++;
    corrections.push({ questionId: q.id, chosen, rightIndex: q.correct });
  }
  return { right, total: questions.length, corrections };
}

// ---- API shapes ---------------------------------------------------------------------------------

/** POST /api/v1/learn/units/:id/quiz-attempts body. */
export const quizSubmitSchema = z.strictObject({
  idemKey: z.uuid(),
  answers: z.array(placementAnswerSchema).min(1).max(UNIT_QUIZ_MAX),
});
export type QuizSubmit = z.infer<typeof quizSubmitSchema>;

const scoreSchema = z.strictObject({
  right: z.int().min(0).max(UNIT_QUIZ_MAX),
  total: z.int().min(1).max(UNIT_QUIZ_MAX),
});

/** One unit in the list, with the trainee's own progress. */
export const unitSummarySchema = z.strictObject({
  id: z.uuid(),
  version: z.int().min(1),
  position: z.int().min(1),
  ...unitSchema.shape,
  completed: z.boolean(),
  completedAt: z.iso.datetime().nullable(),
  attempts: z.int().min(0),
  best: scoreSchema.nullable(),
  last: scoreSchema.extend({ at: z.iso.datetime() }).nullable(),
});
export type UnitSummary = z.infer<typeof unitSummarySchema>;

export const unitListSchema = z.strictObject({ units: z.array(unitSummarySchema) });
export type UnitList = z.infer<typeof unitListSchema>;

/** A quiz question as the browser sees it before answering: no right option, no weight. */
export const quizPublicQuestionSchema = z.strictObject({
  id: z.uuid(),
  version: z.int().min(1),
  text: z.string().min(1).max(500),
  options: z.array(z.string().min(1).max(300)).min(2).max(6),
});
export type QuizPublicQuestion = z.infer<typeof quizPublicQuestionSchema>;

export const unitDetailSchema = unitSummarySchema.extend({
  phrases: z.array(phraseSchema.extend({ id: z.uuid() })),
  questions: z.array(quizPublicQuestionSchema).max(UNIT_QUIZ_MAX),
});
export type UnitDetail = z.infer<typeof unitDetailSchema>;

/** The graded attempt, with the correction of every question (shown after submission). */
export const quizResultSchema = z.strictObject({
  id: z.uuid(),
  unitId: z.uuid(),
  ...scoreSchema.shape,
  /** This attempt reached the threshold. */
  passed: z.boolean(),
  /** The unit is completed now (by this or an earlier attempt; completion is permanent). */
  completed: z.boolean(),
  corrections: z.array(
    z.strictObject({
      questionId: z.uuid(),
      chosen: z.int().min(0).max(5),
      rightIndex: z.int().min(0).max(5),
    }),
  ),
  at: z.iso.datetime(),
});
export type QuizResult = z.infer<typeof quizResultSchema>;

/** Problem type of a 409: a quiz question was republished after the unit was loaded. */
export const QUIZ_STALE = 'urn:beh:problem:quiz-stale';
