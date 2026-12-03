// T-19 (FR-18, A-03) critical: the attempt rules and the draw as pure functions — BVA on the
// attempts (3 / 4), the 24 h gap (23:59:59 / 24:00:00), the 40 min + 60 s window (accepted at
// +60 s, refused at +61 s), resets, the refusal order, a worst-case grid over
// (units × attempts × gap), and draw properties (20 distinct, 5 per level, any pool ≥ 20).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FINAL_DURATION_MS, FINAL_GAP_MS, LEVELS } from '@beh/shared';
import fc from 'fast-check';
import type { AttemptRow, PoolRow } from '../../apps/server/src/modules/final/repo.ts';
import { draw, isOpen, rules } from '../../apps/server/src/modules/final/service.ts';
import { placeAnswers } from '../../apps/server/src/modules/final/submit.ts';

const T0 = Date.UTC(2026, 10, 1, 8);
const S = 1000;

function attempt(startMs: number, submittedAfterMs: number | null): AttemptRow {
  return {
    id: crypto.randomUUID(),
    question_ids: [],
    question_versions: [],
    started_at: new Date(startMs),
    deadline_at: new Date(startMs + FINAL_DURATION_MS),
    submitted_at: submittedAfterMs === null ? null : new Date(startMs + submittedAfterMs),
    score: submittedAfterMs === null ? null : '50',
    level: submittedAfterMs === null ? null : 'B1',
  };
}

test('FR-18: an attempt is open until deadline + 60 s — +60 s open, +61 s closed, submitted closed', () => {
  const a = attempt(T0, null);
  const at = (ms: number) => new Date(T0 + FINAL_DURATION_MS + ms);
  assert.equal(isOpen(a, new Date(T0)), true);
  assert.equal(isOpen(a, at(0)), true, '40:00');
  assert.equal(isOpen(a, at(60 * S)), true, '40:00 + 60 s');
  assert.equal(isOpen(a, at(61 * S)), false, '40:00 + 61 s');
  assert.equal(isOpen(attempt(T0, 10 * S), new Date(T0 + 20 * S)), false);
});

test('FR-18/A-03: attempts BVA — 2 and 3 used, the 4th refused; a reset counts from 0 again', () => {
  const day = FINAL_GAP_MS;
  const three = [attempt(T0, S), attempt(T0 + 2 * day, S), attempt(T0 + 4 * day, S)];
  const now = new Date(T0 + 10 * day);
  assert.equal(rules(three.slice(0, 2), null, 7, false, now).blocked, null);
  assert.deepEqual(
    [rules(three, null, 7, false, now).blocked, rules(three, null, 7, false, now).attemptsLeft],
    ['attempts', 0],
  );
  const reset = rules(three, new Date(T0 + 5 * day), 7, false, now);
  assert.deepEqual([reset.blocked, reset.attemptsUsed, reset.attemptsLeft], [null, 0, 3]);
  const after = [...three, attempt(T0 + 6 * day, S)];
  assert.equal(rules(after, new Date(T0 + 5 * day), 7, false, now).attemptsUsed, 1);
});

test('FR-18 (A-03): 24 h gap from the end of the latest attempt — 23:59:59 waits, 24:00:00 may start', () => {
  const submitted = attempt(T0, 30 * 60 * S);
  const end = T0 + 30 * 60 * S;
  const wait = rules([submitted], null, 7, false, new Date(end + FINAL_GAP_MS - S));
  assert.equal(wait.blocked, 'wait');
  assert.equal(wait.waitUntil?.getTime(), end + FINAL_GAP_MS);
  assert.equal(rules([submitted], null, 7, false, new Date(end + FINAL_GAP_MS)).blocked, null);
  // never submitted (expired): the gap runs from its deadline
  const expired = attempt(T0, null);
  const deadline = T0 + FINAL_DURATION_MS;
  assert.equal(
    rules([expired], null, 7, false, new Date(deadline + FINAL_GAP_MS - S)).blocked,
    'wait',
  );
  const ok = rules([expired], null, 7, false, new Date(deadline + FINAL_GAP_MS));
  assert.deepEqual([ok.blocked, ok.attemptsUsed, ok.open], [null, 1, undefined]);
});

test('FR-18: refusal order — certified, then units (6 / 7), then attempts, then wait', () => {
  const now = new Date(T0 + FINAL_DURATION_MS + 61 * S);
  const many = [
    attempt(T0 - 9 * FINAL_GAP_MS, S),
    attempt(T0 - 5 * FINAL_GAP_MS, S),
    attempt(T0, null),
  ];
  assert.equal(rules(many, null, 7, true, now).blocked, 'certified');
  assert.equal(rules(many, null, 6, false, now).blocked, 'units');
  assert.equal(rules(many, null, 7, false, now).blocked, 'attempts');
  assert.equal(rules(many.slice(1), null, 7, false, now).blocked, 'wait');
  assert.equal(rules([], null, 6, false, now).blocked, 'units');
  assert.equal(rules([], null, 7, false, now).blocked, null);
});

test('FR-18: worst case 7×5×5 over units × attempts used × time since the last end', () => {
  const units = [0, 1, 6, 7, 8, 10, 100];
  const used = [0, 1, 2, 3, 4];
  const since = [0, S, FINAL_GAP_MS - S, FINAL_GAP_MS, FINAL_GAP_MS + S];
  let cells = 0;
  for (const u of units) {
    for (const n of used) {
      for (const d of since) {
        const list = Array.from({ length: n }, (_, i) =>
          attempt(T0 - (n - i) * 3 * FINAL_GAP_MS, S),
        );
        const lastEnd = list.at(-1)?.submitted_at?.getTime() ?? 0;
        const now = new Date(n ? lastEnd + d : T0);
        const r = rules(list, null, u, false, now);
        let want: string | null = null;
        if (u < 7) want = 'units';
        else if (n >= 3) want = 'attempts';
        else if (n > 0 && d < FINAL_GAP_MS) want = 'wait';
        assert.equal(r.blocked, want, `${u} units, ${n} used, +${d}`);
        assert.equal(r.attemptsLeft, Math.max(0, 3 - n));
        cells++;
      }
    }
  }
  assert.equal(cells, 175);
});

function pool(perLevel: readonly number[]): PoolRow[] {
  return LEVELS.flatMap((level, l) =>
    Array.from({ length: perLevel[l] ?? 0 }, (_, i) => ({
      id: `${level}-${i}`,
      version: 1,
      level,
    })),
  );
}

test('FR-18 (A-03): the draw — 20 distinct, 5 per level from the 72 bank; a short level is topped up; < 20 → null', () => {
  const full = draw(pool([18, 18, 18, 18])) as PoolRow[];
  assert.equal(full.length, 20);
  assert.equal(new Set(full.map((q) => q.id)).size, 20);
  for (const level of LEVELS) assert.equal(full.filter((q) => q.level === level).length, 5);
  const short = draw(pool([2, 18, 0, 18])) as PoolRow[];
  assert.equal(short.length, 20);
  assert.equal(short.filter((q) => q.level === 'A2').length, 2);
  assert.equal(new Set(short.map((q) => q.id)).size, 20);
  assert.equal(draw(pool([5, 5, 5, 4])), null, '19 questions');
  assert.equal((draw(pool([5, 5, 5, 5])) as PoolRow[]).length, 20, 'exactly 20');
});

test('FR-18 (A-03) property: any pool ≥ 20 gives 20 distinct questions with min(5, n_level) of each level', () => {
  fc.assert(
    fc.property(
      fc.array(fc.integer({ min: 0, max: 30 }), { minLength: 4, maxLength: 4 }),
      fc.infiniteStream(fc.nat()),
      (counts, stream) => {
        const p = pool(counts);
        const rand = (n: number) => (stream.next().value as number) % n;
        const out = draw(p, rand);
        if (p.length < 20) return assert.equal(out, null);
        assert.ok(out);
        assert.equal(out.length, 20);
        assert.equal(new Set(out.map((q) => q.id)).size, 20);
        LEVELS.forEach((level, l) => {
          const n = out.filter((q) => q.level === level).length;
          assert.ok(n >= Math.min(5, counts[l] as number));
        });
      },
    ),
  );
});

test('FR-18 (A-03): the draw uses every order — a crude uniformity check of the first slot over 4000 draws', () => {
  const p = pool([18, 18, 18, 18]);
  const first = new Map<string, number>();
  for (let i = 0; i < 4000; i++) {
    const q = (draw(p) as PoolRow[])[0] as PoolRow;
    first.set(q.level, (first.get(q.level) ?? 0) + 1);
  }
  for (const level of LEVELS) {
    const n = first.get(level) ?? 0;
    assert.ok(n > 800 && n < 1200, `${level}: ${n} of 4000`);
  }
});

test('FR-18: placeAnswers — by drawn position; unknown, duplicate or out-of-range → null', () => {
  const ids = ['a', 'b', 'c'];
  const key = [
    { correct: 0, weight: 1, options: 4 },
    { correct: 1, weight: 1, options: 2 },
    { correct: 2, weight: 1, options: 3 },
  ];
  assert.deepEqual(
    placeAnswers(ids, key, [
      { questionId: 'c', answerIndex: 2 },
      { questionId: 'a', answerIndex: 3 },
    ]),
    [3, null, 2],
  );
  assert.deepEqual(placeAnswers(ids, key, []), [null, null, null]);
  assert.equal(placeAnswers(ids, key, [{ questionId: 'x', answerIndex: 0 }]), null);
  const dup = { questionId: 'a', answerIndex: 0 };
  assert.equal(placeAnswers(ids, key, [dup, dup]), null);
  assert.equal(placeAnswers(ids, key, [{ questionId: 'b', answerIndex: 1 }]) !== null, true);
  assert.equal(
    placeAnswers(ids, key, [{ questionId: 'b', answerIndex: 2 }]),
    null,
    'index = options',
  );
});
