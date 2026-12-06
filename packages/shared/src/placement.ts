import { z } from 'zod';
import { type LEVELS, levelSchema } from './content.ts';

/**
 * T-08 / FR-08: placement test. Scoring and levels live here so the final assessment (A-09) uses
 * the very same thresholds; the correct answers themselves never leave the server.
 */
export type Level = (typeof LEVELS)[number];

/** A-02: at most one retake every 30 days, counted from the latest attempt. */
export const PLACEMENT_RETAKE_DAYS = 30;
export const PLACEMENT_RETAKE_MS = PLACEMENT_RETAKE_DAYS * 24 * 60 * 60 * 1000;
/** Upper bound on questions per test (and so on answers per submission). */
export const PLACEMENT_MAX_QUESTIONS = 50;

/**
 * score = ⌊(earned ÷ total) × 100 + 0.5⌋, in exact integer arithmetic:
 * ⌊100e/t + 1/2⌋ = ⌊(200e + t) / 2t⌋, so 34.5 can never become 34.4999… O(1).
 * Throws RangeError for a total < 1 or earned outside [0, total] (both are programming errors).
 */
export function placementScore(earned: number, total: number): number {
  if (!Number.isSafeInteger(total) || total < 1) throw new RangeError('total must be ≥ 1');
  if (!Number.isSafeInteger(earned) || earned < 0 || earned > total) {
    throw new RangeError('earned must be in [0, total]');
  }
  return Math.floor((200 * earned + total) / (2 * total));
}

/** < 35 A2, 35–59 B1, 60–84 B2, ≥ 85 C1 (the prototype's thresholds). O(1). */
export function levelFor(score: number): Level {
  if (score < 35) return 'A2';
  if (score < 60) return 'B1';
  if (score < 85) return 'B2';
  return 'C1';
}

export interface GradedQuestion {
  id: string;
  version: number;
  correct: number;
  weight: number;
}

/**
 * Grades a complete answer sheet (validated by the caller: one answer per question). O(n).
 * Returns the weight earned, the total weight, the score and the level.
 */
export function gradePlacement(
  questions: readonly GradedQuestion[],
  answers: ReadonlyMap<string, number>,
): { earned: number; total: number; score: number; level: Level } {
  let earned = 0;
  let total = 0;
  for (const q of questions) {
    total += q.weight;
    if (answers.get(q.id) === q.correct) earned += q.weight;
  }
  const score = placementScore(earned, total);
  return { earned, total, score, level: levelFor(score) };
}

// ---- API shapes ---------------------------------------------------------------------------------

/** One answer: the question and the exact version the trainee was shown, and the option index. */
export const placementAnswerSchema = z.strictObject({
  questionId: z.uuid(),
  version: z.int().min(1).max(1_000_000),
  answerIndex: z.int().min(0).max(5),
});

/** POST /api/v1/learn/placement/attempts body. */
export const placementSubmitSchema = z.strictObject({
  idemKey: z.uuid(),
  answers: z.array(placementAnswerSchema).min(1).max(PLACEMENT_MAX_QUESTIONS),
});
export type PlacementSubmit = z.infer<typeof placementSubmitSchema>;

const text = (max: number) => z.string().min(1).max(max);

/** A question as the browser sees it: no correct index, no weight. */
export const placementPublicQuestionSchema = z.strictObject({
  id: z.uuid(),
  version: z.int().min(1),
  text: text(500),
  options: z.array(text(300)).min(2).max(6),
  listen: text(500).optional(),
});
export type PlacementPublicQuestion = z.infer<typeof placementPublicQuestionSchema>;

export const placementResultSchema = z.strictObject({
  id: z.uuid(),
  score: z.int().min(0).max(100),
  level: levelSchema,
  at: z.iso.datetime(),
});
export type PlacementResult = z.infer<typeof placementResultSchema>;

export const placementStatusSchema = z.strictObject({
  /** A-02: the first attempt is the official "before program" result. */
  official: placementResultSchema.nullable(),
  latest: placementResultSchema.nullable(),
  attempts: z.int().min(0),
  canAttempt: z.boolean(),
  /** When the next attempt is allowed; null when one is allowed now. */
  nextAttemptAt: z.iso.datetime().nullable(),
});
export type PlacementStatus = z.infer<typeof placementStatusSchema>;

export const placementViewSchema = z.strictObject({
  questions: z.array(placementPublicQuestionSchema),
  status: placementStatusSchema,
});
export type PlacementView = z.infer<typeof placementViewSchema>;

/** POST answer: the stored attempt (the original one on an idempotent replay). */
export const placementSubmitResponseSchema = placementResultSchema.extend({
  official: z.boolean(),
});
export type PlacementSubmitResponse = z.infer<typeof placementSubmitResponseSchema>;

/** Problem type of a 409: a question was republished after the test was loaded. */
export const PLACEMENT_STALE = 'urn:beh:problem:placement-stale';
/** Problem type of a 429: A-02 retake window; Retry-After carries the wait in seconds. */
export const PLACEMENT_RETAKE_WAIT = 'urn:beh:problem:placement-retake-wait';
