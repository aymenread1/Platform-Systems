import {
  type ContentBody,
  type GradedQuestion,
  gradePlacement,
  PLACEMENT_RETAKE_MS,
  type PlacementResult,
  type PlacementStatus,
  type PlacementSubmit,
  type PlacementView,
  parseContentBody,
  placementResultSchema,
  toPublic,
} from '@beh/shared';
import type { TransactionSql } from 'postgres';
import * as repo from './repo.ts';

interface Question extends GradedQuestion {
  body: ContentBody<'placement_q'>;
}

/** Published questions with their full (private) bodies, validated. O(n). */
async function loadQuestions(tx: TransactionSql): Promise<Question[]> {
  return (await repo.publishedQuestions(tx)).map((r) => {
    const body = parseContentBody('placement_q', r.body);
    return { id: r.id, version: r.version, correct: body.correct, weight: body.weight, body };
  });
}

const toResult = (r: repo.AttemptRow): PlacementResult =>
  placementResultSchema.parse({
    id: r.id,
    score: Number(r.score),
    level: r.level,
    at: r.created_at.toISOString(),
  });

/**
 * A-02: an attempt is allowed when there is none yet or 30 days have passed since the latest one
 * (exactly 30 days is allowed). Returns when the next one is allowed, or null when it is now. O(1).
 */
export function waitUntil(latest: repo.AttemptRow | undefined, now: Date): Date | null {
  if (!latest) return null;
  const next = new Date(latest.created_at.getTime() + PLACEMENT_RETAKE_MS);
  return now < next ? next : null;
}

function statusOf(rows: repo.AttemptRow[], now: Date): PlacementStatus {
  const first = rows[0];
  const last = rows.at(-1);
  const wait = waitUntil(last, now);
  return {
    official: first ? toResult(first) : null,
    latest: last ? toResult(last) : null,
    attempts: rows.length,
    canAttempt: wait === null,
    nextAttemptAt: wait ? wait.toISOString() : null,
  };
}

/** GET: the public questions (no correct index, no weight) and the user's own status. O(n + a). */
export async function view(tx: TransactionSql, userId: string, now: Date): Promise<PlacementView> {
  const questions = (await loadQuestions(tx)).map((q) => ({
    id: q.id,
    version: q.version,
    ...toPublic('placement_q', q.body),
  }));
  return { questions, status: statusOf(await repo.attemptsOf(tx, userId), now) };
}

type Sheet = PlacementSubmit['answers'];

/**
 * Checks the answer sheet against the published test: exactly one answer per published question,
 * each index within that question's options. A known question answered at another version, or a
 * question in `retired` (released once, archived since), means the test changed after it was
 * loaded ('stale', 409: the page reloads the test). Grading against the versions served instead
 * was rejected: the score and level are defined on the current test (FR-08), and the first
 * attempt is the official one (A-02), so it must not be graded on a test that no longer exists.
 * Any other unknown id is 'invalid'. O(n).
 */
export function checkSheet(
  questions: readonly Question[],
  sheet: Sheet,
  retired: ReadonlySet<string> = new Set(),
): Map<string, number> | 'invalid' | 'stale' {
  const byId = new Map(questions.map((q) => [q.id, q]));
  const answers = new Map<string, number>();
  let stale = false;
  for (const a of sheet) {
    const q = byId.get(a.questionId);
    if (!q && retired.has(a.questionId)) return 'stale';
    if (!q || answers.has(a.questionId)) return 'invalid';
    if (a.version !== q.version) stale = true;
    else if (a.answerIndex >= q.body.options.length) return 'invalid';
    answers.set(a.questionId, a.answerIndex);
  }
  if (answers.size !== questions.length) return 'invalid';
  return stale ? 'stale' : answers;
}

export type SubmitOutcome =
  | { kind: 'created' | 'replayed'; result: PlacementResult; official: boolean }
  | { kind: 'invalid' }
  | { kind: 'stale' }
  | { kind: 'wait'; until: Date };

export interface Submitter {
  tenantId: string;
  userId: string;
}

/**
 * POST: grades and stores one attempt. Under a per-user lock: a known idempotency key returns the
 * stored attempt unchanged; otherwise A-02 is checked, the sheet validated and graded against the
 * published versions, and the attempt stored with (id, version, index) per answer. O(n + a).
 */
export async function submit(
  tx: TransactionSql,
  who: Submitter,
  body: PlacementSubmit,
  now: Date,
): Promise<SubmitOutcome> {
  await repo.lockUser(tx, who.userId);
  const rows = await repo.attemptsOf(tx, who.userId);
  const existing = await repo.findByKey(tx, who.userId, body.idemKey);
  if (existing) {
    const official = rows[0]?.id === existing.id;
    return { kind: 'replayed', result: toResult(existing), official };
  }
  const wait = waitUntil(rows.at(-1), now);
  if (wait) return { kind: 'wait', until: wait };

  const questions = await loadQuestions(tx);
  const known = new Set(questions.map((q) => q.id));
  const unknown = body.answers.map((a) => a.questionId).filter((id) => !known.has(id));
  const retired = unknown.length ? new Set(await repo.releasedIds(tx, unknown)) : undefined;
  const answers = checkSheet(questions, body.answers, retired);
  if (typeof answers === 'string') return { kind: answers };
  const { score, level } = gradePlacement(questions, answers);
  const stored = await repo.insertAttempt(tx, {
    tenantId: who.tenantId,
    userId: who.userId,
    answers: questions.map((q) => ({
      questionId: q.id,
      version: q.version,
      answerIndex: answers.get(q.id) as number,
    })),
    score,
    level,
    idemKey: body.idemKey,
    at: now,
  });
  return { kind: 'created', result: toResult(stored), official: rows.length === 0 };
}
