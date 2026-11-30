import { randomInt } from 'node:crypto';
import {
  FINAL_DURATION_MS,
  FINAL_GAP_MS,
  FINAL_GRACE_MS,
  FINAL_MAX_ATTEMPTS,
  FINAL_PER_LEVEL,
  FINAL_QUESTIONS,
  FINAL_UNITS_REQUIRED,
  type FinalAttempt,
  type FinalResult,
  type FinalView,
  finalResultSchema,
  LEVELS,
  PROGRAM,
  parseContentBody,
  passesFinal,
  toPublic,
} from '@beh/shared';
import type { TransactionSql } from 'postgres';
import * as certs from '../certificates/repo.ts';
import * as repo from './repo.ts';

export interface Who {
  tenantId: string;
  userId: string;
}

/** An attempt is open until its deadline + 60 s grace, and only while unsubmitted. O(1). */
export const isOpen = (a: repo.AttemptRow, now: Date): boolean =>
  a.submitted_at === null && now.getTime() <= a.deadline_at.getTime() + FINAL_GRACE_MS;

/** When an attempt ended: its submission, or its deadline when it was never submitted. */
const endOf = (a: repo.AttemptRow): Date => a.submitted_at ?? a.deadline_at;

export interface Rules {
  attemptsUsed: number;
  attemptsLeft: number;
  open: repo.AttemptRow | undefined;
  /** When the 24 h gap after the latest attempt ends, if that is still ahead. */
  waitUntil: Date | null;
  blocked: FinalView['blocked'];
}

/**
 * A-03 / FR-18 from the user's attempts (oldest first), last reset, completed units and whether
 * a certificate exists. Attempts started after the latest reset count (an expired, never
 * submitted one too); the 24 h gap runs from the end of the latest attempt, reset or not.
 * Refusal order: certified, units, attempts, wait. O(a).
 */
export function rules(
  attempts: readonly repo.AttemptRow[],
  resetAt: Date | null,
  units: number,
  certified: boolean,
  now: Date,
): Rules {
  const used = attempts.filter((a) => !resetAt || a.started_at > resetAt).length;
  const latest = attempts.at(-1);
  const gapEnd = latest ? new Date(endOf(latest).getTime() + FINAL_GAP_MS) : null;
  const waitUntil = gapEnd && now < gapEnd ? gapEnd : null;
  let blocked: FinalView['blocked'] = null;
  if (certified) blocked = 'certified';
  else if (units < FINAL_UNITS_REQUIRED) blocked = 'units';
  else if (used >= FINAL_MAX_ATTEMPTS) blocked = 'attempts';
  else if (waitUntil) blocked = 'wait';
  return {
    attemptsUsed: used,
    attemptsLeft: Math.max(0, FINAL_MAX_ATTEMPTS - used),
    open: latest && isOpen(latest, now) ? latest : undefined,
    waitUntil,
    blocked,
  };
}

export type Rand = (n: number) => number;
const cryptoRand: Rand = (n) => randomInt(n);

/** Moves k random items of `xs` (Fisher–Yates prefix) to its front and returns them. O(n). */
function takeRandom<T>(xs: T[], k: number, rand: Rand): T[] {
  const m = Math.min(k, xs.length);
  for (let i = 0; i < m; i++) {
    const j = i + rand(xs.length - i);
    [xs[i], xs[j]] = [xs[j] as T, xs[i] as T];
  }
  return xs.slice(0, m);
}

/**
 * A-03 draw: FINAL_PER_LEVEL questions of each level, a level short of questions topped up from
 * the rest of the pool, then the 20 shuffled so levels are interleaved. null when the pool has
 * fewer than 20. Uses a cryptographic RNG by default. O(p) for a pool of p.
 */
export function draw(
  pool: readonly repo.PoolRow[],
  rand: Rand = cryptoRand,
): repo.PoolRow[] | null {
  if (pool.length < FINAL_QUESTIONS) return null;
  const picked: repo.PoolRow[] = [];
  const rest: repo.PoolRow[] = [];
  for (const level of LEVELS) {
    const of = pool.filter((q) => q.level === level);
    const take = takeRandom(of, FINAL_PER_LEVEL, rand);
    picked.push(...take);
    rest.push(...of.slice(take.length));
  }
  picked.push(...takeRandom(rest, FINAL_QUESTIONS - picked.length, rand));
  return takeRandom(picked, picked.length, rand);
}

/** The attempt as the browser sees it: questions (no answers, no level) in their drawn order. */
export async function publicAttempt(
  tx: TransactionSql,
  a: repo.AttemptRow,
  now: Date,
): Promise<FinalAttempt> {
  const rows = await repo.questionsAt(tx, a.question_ids, a.question_versions);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const questions = a.question_ids.map((id) => {
    const r = byId.get(id) as repo.QuestionRow;
    return { id, ...toPublic('final_q', parseContentBody('final_q', r.body)) };
  });
  return {
    id: a.id,
    startedAt: a.started_at.toISOString(),
    deadlineAt: a.deadline_at.toISOString(),
    now: now.toISOString(),
    questions,
  };
}

export function toResult(a: repo.AttemptRow, serial: string | null): FinalResult {
  return finalResultSchema.parse({
    id: a.id,
    score: Number(a.score),
    level: a.level,
    passed: passesFinal(Number(a.score)),
    submittedAt: (a.submitted_at as Date).toISOString(),
    certificate: serial,
  });
}

interface Snapshot {
  attempts: repo.AttemptRow[];
  rules: Rules;
  serial: string | null;
  units: number;
}

/** Everything the rules need, read in four index-backed queries. O(a). */
export async function snapshot(tx: TransactionSql, userId: string, now: Date): Promise<Snapshot> {
  const attempts = await repo.attemptsOf(tx, userId);
  const resetAt = await repo.lastReset(tx, userId);
  const units = await repo.completedUnits(tx, userId);
  const cert = await certs.ofUser(tx, userId, PROGRAM);
  const r = rules(attempts, resetAt, units, cert !== undefined, now);
  return { attempts, rules: r, serial: cert?.serial ?? null, units };
}

/** GET /learn/final: the trainee's status, the open attempt (if any) and the latest result. */
export async function view(tx: TransactionSql, userId: string, now: Date): Promise<FinalView> {
  const s = await snapshot(tx, userId, now);
  const last = s.attempts.filter((a) => a.submitted_at !== null).at(-1);
  return {
    completedUnits: s.units,
    requiredUnits: FINAL_UNITS_REQUIRED,
    attemptsUsed: s.rules.attemptsUsed,
    attemptsLeft: s.rules.attemptsLeft,
    nextStartAt: s.rules.waitUntil?.toISOString() ?? null,
    blocked: s.rules.open ? null : s.rules.blocked,
    open: s.rules.open ? await publicAttempt(tx, s.rules.open, now) : null,
    last: last ? toResult(last, s.serial) : null,
  };
}

export type StartOutcome =
  | { kind: 'created' | 'open'; attempt: FinalAttempt }
  | { kind: 'refused'; reason: 'certified' | 'units' | 'attempts' }
  | { kind: 'wait'; until: Date }
  | { kind: 'unavailable' };

/**
 * POST /learn/final/start under the user's lock: the open attempt is returned as is; otherwise
 * the rules are checked and 20 questions drawn and stored with their versions and order. O(p).
 */
export async function start(
  tx: TransactionSql,
  who: Who,
  now: Date,
  rand?: Rand,
): Promise<StartOutcome> {
  await repo.lockUser(tx, who.userId);
  const { rules: r } = await snapshot(tx, who.userId, now);
  if (r.open) return { kind: 'open', attempt: await publicAttempt(tx, r.open, now) };
  if (r.blocked === 'wait') return { kind: 'wait', until: r.waitUntil as Date };
  if (r.blocked) return { kind: 'refused', reason: r.blocked };
  const picked = draw(await repo.finalPool(tx), rand);
  if (!picked) return { kind: 'unavailable' };
  const row = await repo.insertAttempt(tx, {
    tenantId: who.tenantId,
    userId: who.userId,
    ids: picked.map((q) => q.id),
    versions: picked.map((q) => q.version),
    at: now,
    deadline: new Date(now.getTime() + FINAL_DURATION_MS),
  });
  return { kind: 'created', attempt: await publicAttempt(tx, row, now) };
}
