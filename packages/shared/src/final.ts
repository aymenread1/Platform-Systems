import { z } from 'zod';
import { levelSchema } from './content.ts';
import { type Level, levelFor, placementScore } from './placement.ts';
import { hasNoNullByte, NULL_BYTE, pgString } from './text.ts';

/**
 * T-19 / T-20 (FR-18, FR-19, FR-20, A-03, A-09): the final assessment and the certificate.
 * Grading runs on the server only; the browser gets the questions without answers, and after
 * submission only the score and level (never which answers were right: the question bank is
 * reused across attempts).
 */

/** FR-18: completed units needed to start. */
export const FINAL_UNITS_REQUIRED = 7;
/** A-03: attempts per trainee until a bank admin resets them. */
export const FINAL_MAX_ATTEMPTS = 3;
/** A-03: wait between attempts, from the end of the previous one (submission or deadline). */
export const FINAL_GAP_MS = 24 * 60 * 60 * 1000;
/** FR-18: attempt length and the grace after it for a late submission. */
export const FINAL_DURATION_MS = 40 * 60 * 1000;
export const FINAL_GRACE_MS = 60 * 1000;
/** A-03: questions per attempt, drawn as FINAL_PER_LEVEL from each of the four levels. */
export const FINAL_QUESTIONS = 20;
export const FINAL_PER_LEVEL = 5;
/** FR-19: pass mark on the unrounded score. */
export const FINAL_PASS_MARK = 70;

/** The one programme the platform certifies (FR-19 «مرة واحدة لكل متدرب في كل برنامج»). */
export const PROGRAM = 'banking-english';
export const PROGRAM_NAME_AR = 'الإنجليزية المصرفية لموظفي الصفوف الأمامية';
export const PROGRAM_NAME_EN = 'Banking English for Front-Line Staff';

/** Unrounded weighted percent, 100e/t. Exact for t ≤ 100 (correctly rounded division). O(1). */
export function finalScore(earned: number, total: number): number {
  placementScore(earned, total); // same range checks (RangeError)
  return (100 * earned) / total;
}

/** FR-19 comparison on the unrounded score: ≥ 70.0 passes, 69.99… does not. O(1). */
export const passesFinal = (score: number): boolean => score >= FINAL_PASS_MARK;

/** FR-19: a certificate is due when both conditions hold. O(1). */
export const certificateDue = (completedUnits: number, score: number): boolean =>
  completedUnits >= FINAL_UNITS_REQUIRED && passesFinal(score);

export interface FinalKeyQuestion {
  correct: number;
  weight: number;
}

/**
 * Grades the answers by position (null = unanswered = wrong). The level uses the placement
 * bands on the placement-rounded score (A-09: same thresholds). The pass decision compares
 * 100e ≥ 70t in integers, so it never depends on floating point. O(n).
 */
export function gradeFinal(
  questions: readonly FinalKeyQuestion[],
  answers: readonly (number | null)[],
): { earned: number; total: number; score: number; level: Level; passed: boolean } {
  let earned = 0;
  let total = 0;
  questions.forEach((q, i) => {
    total += q.weight;
    if (answers[i] === q.correct) earned += q.weight;
  });
  const score = finalScore(earned, total);
  const level = levelFor(placementScore(earned, total));
  return { earned, total, score, level, passed: 100 * earned >= FINAL_PASS_MARK * total };
}

// ---- API shapes ---------------------------------------------------------------------------------

const text = (max: number) => z.string().min(1).max(max).refine(hasNoNullByte, NULL_BYTE);

export const finalPublicQuestionSchema = z.strictObject({
  id: z.uuid(),
  text: text(500),
  options: z.array(text(300)).min(2).max(6),
});
export type FinalPublicQuestion = z.infer<typeof finalPublicQuestionSchema>;

/** An open attempt: the drawn questions in their stored order and the server's deadline. */
export const finalAttemptSchema = z.strictObject({
  id: z.uuid(),
  startedAt: z.iso.datetime(),
  deadlineAt: z.iso.datetime(),
  /** The server clock, so the browser's timer does not depend on the device clock. */
  now: z.iso.datetime(),
  questions: z.array(finalPublicQuestionSchema).min(1).max(FINAL_QUESTIONS),
});
export type FinalAttempt = z.infer<typeof finalAttemptSchema>;

/** POST …/submit: an answer per question at most (unanswered ones may be left out). */
export const finalSubmitSchema = z.strictObject({
  answers: z
    .array(z.strictObject({ questionId: z.uuid(), answerIndex: z.int().min(0).max(5) }))
    .max(FINAL_QUESTIONS),
});
export type FinalSubmit = z.infer<typeof finalSubmitSchema>;

export const finalResultSchema = z.strictObject({
  id: z.uuid(),
  /** Unrounded; the browser rounds for display only. */
  score: z.number().min(0).max(100),
  level: levelSchema,
  passed: z.boolean(),
  submittedAt: z.iso.datetime(),
  /** The serial of the certificate this trainee holds, if any. */
  certificate: z.string().nullable(),
});
export type FinalResult = z.infer<typeof finalResultSchema>;

export const finalViewSchema = z.strictObject({
  completedUnits: z.int().min(0),
  requiredUnits: z.int(),
  attemptsUsed: z.int().min(0),
  attemptsLeft: z.int().min(0),
  /** When the next attempt may start (24 h rule); null when now or never. */
  nextStartAt: z.iso.datetime().nullable(),
  /** Why a start is refused now, or null when it is allowed. */
  blocked: z.enum(['units', 'attempts', 'wait', 'certified']).nullable(),
  open: finalAttemptSchema.nullable(),
  last: finalResultSchema.nullable(),
});
export type FinalView = z.infer<typeof finalViewSchema>;

export const certificateSchema = z.strictObject({
  serial: z.string(),
  programAr: z.string(),
  programEn: z.string(),
  holderName: z.string(),
  level: levelSchema,
  issuedAt: z.iso.datetime(),
  revoked: z.boolean(),
  /** Path of the public verification page (FR-20); the token is the holder's to share. */
  verifyPath: z.string().regex(/^\/verify\/[A-Za-z0-9_-]{43}$/),
});
export type Certificate = z.infer<typeof certificateSchema>;

/** GET /admin/users/:id/final (bank_admin): the trainee's attempts and certificate. */
export const adminFinalSchema = z.strictObject({
  attemptsUsed: z.int().min(0),
  attemptsLeft: z.int().min(0),
  certificate: z
    .strictObject({
      id: z.uuid(),
      serial: z.string(),
      level: levelSchema,
      issuedAt: z.iso.datetime(),
      revokedAt: z.iso.datetime().nullable(),
      revokeReason: z.string().nullable(),
    })
    .nullable(),
});
export type AdminFinal = z.infer<typeof adminFinalSchema>;

/** POST /admin/certificates/:id/revoke: the reason, 1–500 characters after trimming. */
export const revokeSchema = z.strictObject({ reason: pgString().trim().min(1).max(500) });
export type RevokeInput = z.infer<typeof revokeSchema>;
/** Its answer. */
export const revokeResultSchema = z.strictObject({
  id: z.uuid(),
  serial: z.string(),
  revoked: z.literal(true),
});

/** Problem types of a refused start or submission (409), and of the 24 h wait (429). */
export const FINAL_NOT_ELIGIBLE = 'urn:beh:problem:final-not-eligible';
export const FINAL_NO_ATTEMPTS = 'urn:beh:problem:final-no-attempts';
export const FINAL_CERTIFIED = 'urn:beh:problem:final-certified';
export const FINAL_WAIT = 'urn:beh:problem:final-wait';
export const FINAL_EXPIRED = 'urn:beh:problem:final-expired';
export const FINAL_UNAVAILABLE = 'urn:beh:problem:final-unavailable';
export const CERTIFICATE_REVOKED = 'urn:beh:problem:certificate-revoked';
/** 409: no configured verify key re-derives the certificate's link (key retired; see SRS FR-19). */
export const CERTIFICATE_KEY_RETIRED = 'urn:beh:problem:certificate-key-retired';
