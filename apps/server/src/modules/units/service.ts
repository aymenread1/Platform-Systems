import {
  type ContentBody,
  gradeQuiz,
  parseContentBody,
  passesQuiz,
  type QuizResult,
  type QuizSubmit,
  quizResultSchema,
  toPublic,
  type UnitDetail,
  type UnitList,
  type UnitSummary,
} from '@beh/shared';
import type { TransactionSql } from 'postgres';
import * as repo from './repo.ts';

interface Question {
  id: string;
  version: number;
  correct: number;
  body: ContentBody<'quiz_q'>;
}

/** The unit's published quiz questions with their full (private) bodies, validated. O(n). */
async function loadQuestions(tx: TransactionSql, unitId: string): Promise<Question[]> {
  return (await repo.childrenOf(tx, unitId, 'quiz_q')).map((r) => {
    const body = parseContentBody('quiz_q', r.body);
    return { id: r.id, version: r.version, correct: body.correct, body };
  });
}

type Progress = Pick<UnitSummary, 'completed' | 'completedAt' | 'attempts' | 'best' | 'last'>;

const NO_PROGRESS: Progress = {
  completed: false,
  completedAt: null,
  attempts: 0,
  best: null,
  last: null,
};

/** The trainee's progress per unit id, from attempts and completions. O(a + c). */
async function progressByUnit(tx: TransactionSql, userId: string): Promise<Map<string, Progress>> {
  const out = new Map<string, Progress>();
  for (const p of await repo.progressOf(tx, userId)) {
    out.set(p.unit_id, {
      ...NO_PROGRESS,
      attempts: p.attempts,
      best: { right: p.best_right, total: p.best_total },
      last: { right: p.last_right, total: p.last_total, at: p.last_at.toISOString() },
    });
  }
  for (const c of await repo.completionsOf(tx, userId)) {
    const p = out.get(c.unit_id) ?? NO_PROGRESS;
    out.set(c.unit_id, { ...p, completed: true, completedAt: c.completed_at.toISOString() });
  }
  return out;
}

function summary(row: repo.ContentRow, progress: Progress | undefined): UnitSummary {
  return {
    id: row.id,
    version: row.version,
    position: row.position,
    ...parseContentBody('unit', row.body),
    ...(progress ?? NO_PROGRESS),
  };
}

/** GET list: every published unit with the trainee's own progress. O(u + a + c). */
export async function list(tx: TransactionSql, userId: string): Promise<UnitList> {
  const progress = await progressByUnit(tx, userId);
  const units = await repo.publishedUnits(tx);
  return { units: units.map((u) => summary(u, progress.get(u.id))) };
}

/** GET one: the unit, its phrases and its quiz without answers; undefined when not published. */
export async function detail(
  tx: TransactionSql,
  userId: string,
  unitId: string,
): Promise<UnitDetail | undefined> {
  const unit = await repo.publishedUnit(tx, unitId);
  if (!unit) return undefined;
  const progress = await progressByUnit(tx, userId);
  const phrases = (await repo.childrenOf(tx, unitId, 'phrase')).map((r) => ({
    id: r.id,
    ...parseContentBody('phrase', r.body),
  }));
  const questions = (await loadQuestions(tx, unitId)).map((q) => ({
    id: q.id,
    version: q.version,
    ...toPublic('quiz_q', q.body),
  }));
  return { ...summary(unit, progress.get(unitId)), phrases, questions };
}

/**
 * Checks the sheet against the unit's published quiz: exactly one answer per question, each index
 * within that question's options. A question of the unit answered at another version means the
 * quiz changed after it was loaded ('stale'). O(n).
 */
export function checkSheet(
  questions: readonly Question[],
  sheet: QuizSubmit['answers'],
): Map<string, number> | 'invalid' | 'stale' {
  const byId = new Map(questions.map((q) => [q.id, q]));
  const answers = new Map<string, number>();
  let stale = false;
  for (const a of sheet) {
    const q = byId.get(a.questionId);
    if (!q || answers.has(a.questionId)) return 'invalid';
    if (a.version !== q.version) stale = true;
    else if (a.answerIndex >= q.body.options.length) return 'invalid';
    answers.set(a.questionId, a.answerIndex);
  }
  if (answers.size !== questions.length) return 'invalid';
  return stale ? 'stale' : answers;
}

export type SubmitOutcome =
  | { kind: 'created'; result: QuizResult; newlyCompleted: boolean }
  | { kind: 'replayed'; result: QuizResult }
  | { kind: 'invalid' }
  | { kind: 'stale' }
  | { kind: 'notFound' };

export interface Submitter {
  tenantId: string;
  userId: string;
}

const toResult = (row: repo.AttemptRow, corrections: QuizResult['corrections'], done: boolean) =>
  quizResultSchema.parse({
    id: row.id,
    unitId: row.unit_id,
    right: row.correct,
    total: row.total,
    passed: passesQuiz(row.correct, row.total),
    completed: done,
    corrections,
    at: row.created_at.toISOString(),
  });

/** Replay: the stored attempt, its corrections re-read from the exact versions it was graded on. */
async function replay(tx: TransactionSql, userId: string, row: repo.AttemptRow) {
  const bodies = new Map(
    (await repo.releasedVersions(tx, row.answers)).map((r) => [
      `${r.id}@${r.version}`,
      parseContentBody('quiz_q', r.body).correct,
    ]),
  );
  const corrections = row.answers.map((a) => ({
    questionId: a.questionId,
    chosen: a.answerIndex,
    rightIndex: bodies.get(`${a.questionId}@${a.version}`) as number,
  }));
  const done = (await repo.isCompleted(tx, userId, row.unit_id)) !== undefined;
  return toResult(row, corrections, done);
}

/**
 * POST: grades and stores one attempt. Under a per-user lock: a known idempotency key returns the
 * stored attempt (for the same unit; another unit → 'invalid'); otherwise the sheet is validated
 * and graded against the published versions, the attempt stored, and the unit completed once when
 * the attempt reaches the threshold (never removed later). O(n).
 */
export async function submit(
  tx: TransactionSql,
  who: Submitter,
  unitId: string,
  body: QuizSubmit,
  now: Date,
): Promise<SubmitOutcome> {
  const unit = await repo.publishedUnit(tx, unitId);
  if (!unit) return { kind: 'notFound' };
  await repo.lockUser(tx, who.userId);
  const existing = await repo.findByKey(tx, who.userId, body.idemKey);
  if (existing) {
    if (existing.unit_id !== unitId) return { kind: 'invalid' };
    return { kind: 'replayed', result: await replay(tx, who.userId, existing) };
  }
  const questions = await loadQuestions(tx, unitId);
  const answers = checkSheet(questions, body.answers);
  if (typeof answers === 'string') return { kind: answers };
  const graded = gradeQuiz(questions, answers);
  const stored = await repo.insertAttempt(tx, {
    ...who,
    unitId,
    unitVersion: unit.version,
    answers: graded.corrections.map((c, i) => ({
      questionId: c.questionId,
      version: (questions[i] as Question).version,
      answerIndex: c.chosen,
    })),
    correct: graded.right,
    total: graded.total,
    idemKey: body.idemKey,
    at: now,
  });
  const passed = passesQuiz(graded.right, graded.total);
  const newlyCompleted =
    passed && (await repo.complete(tx, { ...who, unitId, attemptId: stored.id, at: now }));
  const done = passed || (await repo.isCompleted(tx, who.userId, unitId)) !== undefined;
  return { kind: 'created', result: toResult(stored, graded.corrections, done), newlyCompleted };
}
