// T-08 / FR-08 (critical): score and level, pure functions in packages/shared.
// Techniques:
// - BVA on every level threshold (34/35, 59/60, 84/85) and on the rounding (raw 34.49 → 34,
//   34.5 → 35, 59.49 → 59, 59.5 → 60, 84.49 → 84, 84.5 → 85), all right = 100 C1, all wrong = 0 A2.
// - Robust worst case 7² over the two interacting inputs of placementScore (earned × total), each
//   at min−1, min, min+1, nominal, max−1, max, max+1 (49 cases), against an independent oracle.
// - Worst case 5³ × 2³ over the interacting grading inputs: three questions, each weight 1–5 (five
//   values) × right/wrong (1,000 sheets), against the oracle and the level thresholds.
// - fast-check: 0 ≤ score ≤ 100 for any sheet; the level never decreases as the score grows; and
//   turning a wrong answer into a right one never lowers the score.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type GradedQuestion, gradePlacement, LEVELS, levelFor, placementScore } from '@beh/shared';
import fc from 'fast-check';

/** Oracle: the s with s − ½ ≤ 100e/t < s + ½, by integer comparison only (no division). */
function oracle(earned: number, total: number): number {
  for (let s = 0; s <= 100; s++) {
    if (2 * total * s - total <= 200 * earned && 200 * earned < 2 * total * s + total) return s;
  }
  throw new Error('no score');
}
const rank = (score: number) => LEVELS.indexOf(levelFor(score));

test('FR-08: level thresholds — BVA 34/35, 59/60, 84/85 and the ends 0 and 100', () => {
  const table: Array<[number, string]> = [
    [0, 'A2'],
    [1, 'A2'],
    [34, 'A2'],
    [35, 'B1'],
    [36, 'B1'],
    [59, 'B1'],
    [60, 'B2'],
    [61, 'B2'],
    [84, 'B2'],
    [85, 'C1'],
    [86, 'C1'],
    [99, 'C1'],
    [100, 'C1'],
  ];
  for (const [score, level] of table) assert.equal(levelFor(score), level, String(score));
});

test('FR-08: rounding — raw 34.49 → 34 A2, 34.5 → 35 B1, 59.5 → 60 B2, 84.5 → 85 C1', () => {
  // [earned, total, raw score, rounded, level]
  const table: Array<[number, number, string, number, string]> = [
    [3449, 10_000, '34.49', 34, 'A2'],
    [69, 200, '34.5', 35, 'B1'],
    [5949, 10_000, '59.49', 59, 'B1'],
    [119, 200, '59.5', 60, 'B2'],
    [8449, 10_000, '84.49', 84, 'B2'],
    [169, 200, '84.5', 85, 'C1'],
    [1, 200, '0.5', 1, 'A2'],
    [199, 200, '99.5', 100, 'C1'],
    [1, 3, '33.33', 33, 'A2'],
    [2, 3, '66.67', 67, 'B2'],
  ];
  for (const [earned, total, raw, score, level] of table) {
    assert.equal(placementScore(earned, total), score, raw);
    assert.equal(levelFor(placementScore(earned, total)), level, raw);
  }
});

test('FR-08: all right = 100 C1, all wrong = 0 A2 (the 12 seeded weights, total 26)', () => {
  const weights = [1, 1, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3];
  const qs: GradedQuestion[] = weights.map((weight, i) => ({
    id: `q${i}`,
    version: 1,
    correct: i % 4,
    weight,
  }));
  const right = new Map(qs.map((q) => [q.id, q.correct]));
  const wrong = new Map(qs.map((q) => [q.id, (q.correct + 1) % 4]));
  assert.deepEqual(gradePlacement(qs, right), { earned: 26, total: 26, score: 100, level: 'C1' });
  assert.deepEqual(gradePlacement(qs, wrong), { earned: 0, total: 26, score: 0, level: 'A2' });
  // A missing answer earns nothing (the API refuses incomplete sheets before grading).
  assert.equal(gradePlacement(qs, new Map()).score, 0);
});

test('FR-08: robust worst case 7×7 over earned × total (valid → oracle, invalid → RangeError)', () => {
  const MAX = 250; // 50 questions × weight 5
  const totals = [0, 1, 2, 125, MAX - 1, MAX, MAX + 1];
  let valid = 0;
  for (const total of totals) {
    const earnedValues = [-1, 0, 1, Math.floor(total / 2), total - 1, total, total + 1];
    for (const earned of earnedValues) {
      if (total >= 1 && earned >= 0 && earned <= total) {
        assert.equal(placementScore(earned, total), oracle(earned, total), `${earned}/${total}`);
        valid++;
      } else {
        assert.throws(() => placementScore(earned, total), RangeError, `${earned}/${total}`);
      }
    }
  }
  // total has no upper limit in the formula itself (the API bounds the questions), so MAX + 1 is
  // valid here: 6 totals × 5 valid earned values.
  assert.equal(valid, 30);
  for (const bad of [Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
    assert.throws(() => placementScore(1, bad), RangeError);
    assert.throws(() => placementScore(bad, 10), RangeError);
  }
});

test('FR-08: worst case 5³ weights × 2³ right/wrong — 1,000 sheets match the oracle', () => {
  const W = [1, 2, 3, 4, 5];
  let n = 0;
  for (const w0 of W)
    for (const w1 of W)
      for (const w2 of W)
        for (let mask = 0; mask < 8; mask++) {
          const ws = [w0, w1, w2];
          const qs = ws.map((weight, i) => ({ id: `q${i}`, version: 1, correct: 1, weight }));
          const answers = new Map(qs.map((q, i) => [q.id, mask & (1 << i) ? 1 : 0]));
          const earned = ws.reduce((s, w, i) => s + (mask & (1 << i) ? w : 0), 0);
          const total = w0 + w1 + w2;
          const got = gradePlacement(qs, answers);
          assert.equal(got.earned, earned);
          assert.equal(got.total, total);
          assert.equal(got.score, oracle(earned, total));
          assert.equal(got.level, levelFor(oracle(earned, total)));
          n++;
        }
  assert.equal(n, 1000);
});

const sheet = fc
  .array(
    fc.record({
      weight: fc.integer({ min: 1, max: 5 }),
      options: fc.integer({ min: 2, max: 6 }),
      seed: fc.nat(),
      pick: fc.nat(),
    }),
    { minLength: 1, maxLength: 50 },
  )
  .map((rows) => {
    const qs = rows.map((r, i) => ({
      id: `q${i}`,
      version: 1,
      correct: r.seed % r.options,
      weight: r.weight,
    }));
    const answers = new Map(rows.map((r, i) => [`q${i}`, r.pick % r.options]));
    return { qs, answers };
  });

test('FR-08: property — 0 ≤ score ≤ 100 and the score matches the oracle for any sheet', () => {
  fc.assert(
    fc.property(sheet, ({ qs, answers }) => {
      const g = gradePlacement(qs, answers);
      assert.ok(Number.isInteger(g.score) && g.score >= 0 && g.score <= 100);
      assert.equal(g.score, oracle(g.earned, g.total));
    }),
    { numRuns: 500 },
  );
});

test('FR-08: property — the level never decreases as the score grows', () => {
  fc.assert(
    fc.property(fc.integer({ min: 0, max: 100 }), fc.integer({ min: 0, max: 100 }), (a, b) => {
      const [lo, hi] = a <= b ? [a, b] : [b, a];
      assert.ok(rank(lo) <= rank(hi));
    }),
    { numRuns: 500 },
  );
});

test('FR-08: property — turning a wrong answer right never lowers the score', () => {
  fc.assert(
    fc.property(sheet, fc.nat(), ({ qs, answers }, at) => {
      const q = qs[at % qs.length] as GradedQuestion;
      const before = gradePlacement(qs, answers).score;
      const fixed = new Map(answers).set(q.id, q.correct);
      assert.ok(gradePlacement(qs, fixed).score >= before);
    }),
    { numRuns: 500 },
  );
});
