import { randomUUID } from 'node:crypto';
import {
  FINAL_UNITS_REQUIRED,
  type FinalResult,
  type FinalSubmit,
  gradeFinal,
  PROGRAM,
  parseContentBody,
} from '@beh/shared';
import type { TransactionSql } from 'postgres';
import * as certs from '../certificates/repo.ts';
import { type CertKeys, tokenHash, verifyToken } from '../certificates/token.ts';
import * as repo from './repo.ts';
import { isOpen, toResult, type Who } from './service.ts';

interface Key {
  correct: number;
  weight: number;
  options: number;
}

/** The answer key of the attempt's questions at their drawn versions, in drawn order. O(n). */
async function keyOf(tx: TransactionSql, a: repo.AttemptRow): Promise<Key[]> {
  const rows = await repo.questionsAt(tx, a.question_ids, a.question_versions);
  const byId = new Map(rows.map((r) => [r.id, parseContentBody('final_q', r.body)]));
  return a.question_ids.map((id) => {
    // content_released keeps every published version, so a drawn one is always there
    const b = byId.get(id) as ReturnType<typeof parseContentBody<'final_q'>>;
    return { correct: b.correct, weight: b.weight, options: b.options.length };
  });
}

/**
 * The answers by drawn position (null = unanswered). An unknown question, a question answered
 * twice or an option index outside the question's options makes the sheet invalid. O(n).
 */
export function placeAnswers(
  ids: readonly string[],
  key: readonly Key[],
  sheet: FinalSubmit['answers'],
): Array<number | null> | null {
  const pos = new Map(ids.map((id, i) => [id, i]));
  const out: Array<number | null> = ids.map(() => null);
  for (const a of sheet) {
    const i = pos.get(a.questionId);
    if (i === undefined || out[i] !== null) return null;
    if (a.answerIndex >= (key[i] as Key).options) return null;
    out[i] = a.answerIndex;
  }
  return out;
}

export interface Issued {
  id: string;
  serial: string;
}

export type SubmitOutcome =
  | { kind: 'created'; result: FinalResult; issued: Issued | null }
  | { kind: 'replayed'; result: FinalResult }
  | { kind: 'notFound' | 'invalid' | 'expired' };

/**
 * FR-19: issues the certificate inside the submission's transaction. A certified trainee cannot
 * start (so cannot reach this), and UNIQUE (user_id, program) refuses a second one anyway.
 */
async function issue(
  tx: TransactionSql,
  who: Who,
  keys: CertKeys,
  a: repo.AttemptRow,
  now: Date,
): Promise<Issued> {
  const id = randomUUID();
  const row = await certs.insert(tx, {
    id,
    tenantId: who.tenantId,
    userId: who.userId,
    program: PROGRAM,
    tokenHash: tokenHash(verifyToken(keys.current, id)),
    holderName: await certs.nameOf(tx, who.userId),
    level: a.level as string,
    attemptId: a.id,
    at: now,
  });
  return { id: row.id, serial: row.serial };
}

/**
 * POST /learn/final/:id/submit under the user's lock. A submitted attempt is replayed unchanged
 * (idempotent, whatever the body); after the deadline + 60 s it is refused; otherwise it is graded
 * against the drawn versions and stored, and the certificate issued when FR-19 holds
 * (≥ 7 completed units and an unrounded score ≥ 70). O(n).
 */
export async function submit(
  tx: TransactionSql,
  who: Who,
  attemptId: string,
  body: FinalSubmit,
  now: Date,
  keys: CertKeys,
): Promise<SubmitOutcome> {
  await repo.lockUser(tx, who.userId);
  const a = await repo.attemptOf(tx, who.userId, attemptId);
  if (!a) return { kind: 'notFound' };
  if (a.submitted_at !== null) {
    const cert = await certs.ofUser(tx, who.userId, PROGRAM);
    return { kind: 'replayed', result: toResult(a, cert?.serial ?? null) };
  }
  if (!isOpen(a, now)) return { kind: 'expired' };
  const key = await keyOf(tx, a);
  const answers = placeAnswers(a.question_ids, key, body.answers);
  if (!answers) return { kind: 'invalid' };
  const g = gradeFinal(key, answers);
  const stored = await repo.submitAttempt(tx, {
    id: a.id,
    answers,
    score: g.score,
    level: g.level,
    at: now,
  });
  const units = await repo.completedUnits(tx, who.userId);
  const issued =
    g.passed && units >= FINAL_UNITS_REQUIRED ? await issue(tx, who, keys, stored, now) : null;
  return { kind: 'created', result: toResult(stored, issued?.serial ?? null), issued };
}
