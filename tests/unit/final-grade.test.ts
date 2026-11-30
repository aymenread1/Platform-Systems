// T-19 / T-20 (FR-18, FR-19, A-09) critical: the pure grading and certificate rules — BVA on the
// pass mark (69.9 / 69.99999 / 70.0) and units (6 / 7), the worst-case grid over
// (units × score), and properties (score in [0, 100], level monotone, certificate iff both
// conditions, the integer pass test equals the unrounded comparison).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  certificateDue,
  FINAL_PASS_MARK,
  FINAL_UNITS_REQUIRED,
  finalScore,
  gradeFinal,
  LEVELS,
  levelFor,
  passesFinal,
  placementScore,
} from '@beh/shared';
import fc from 'fast-check';

test('FR-19: pass mark BVA on the unrounded score — 69.9 and 69.99999 fail, 70.0 passes', () => {
  for (const [score, want] of [
    [0, false],
    [69, false],
    [69.9, false],
    [69.99999, false],
    [69.99999999999999, false],
    [70, true],
    [70.0000001, true],
    [70.1, true],
    [100, true],
  ] as const) {
    assert.equal(passesFinal(score), want, String(score));
  }
  assert.equal(Math.round(69.9), FINAL_PASS_MARK, '69.9 displays as 70% yet fails');
});

test('FR-18/FR-19: units BVA — 6 never earns a certificate, 7 does with a pass', () => {
  for (const [units, score, want] of [
    [0, 100, false],
    [6, 100, false],
    [7, 70, true],
    [7, 69.9, false],
    [8, 70, true],
    [10, 100, true],
  ] as const) {
    assert.equal(certificateDue(units, score), want, `${units} units, ${score}`);
  }
});

test('FR-19: worst case 7×7 over units {0,5,6,7,8,9,10} × score {0,69,69.9,69.99999,70,70.1,100}', () => {
  const units = [0, 5, 6, 7, 8, 9, 10];
  const scores = [0, 69, 69.9, 69.99999, 70, 70.1, 100];
  let issued = 0;
  for (const u of units) {
    for (const s of scores) {
      const want = u >= FINAL_UNITS_REQUIRED && s >= 70;
      assert.equal(certificateDue(u, s), want, `${u}/${s}`);
      if (want) issued++;
    }
  }
  assert.equal(issued, 4 * 3, 'only the 4 unit values ≥ 7 × the 3 scores ≥ 70');
});

test('FR-18: gradeFinal — weighted, unanswered counts wrong, level from the placement bands (A-09)', () => {
  // 20 questions: 5 of each level, weights 1–4 (as the seeded bank): total 50.
  const qs = LEVELS.flatMap((_, l) =>
    Array.from({ length: 5 }, () => ({ correct: 1, weight: l + 1 })),
  );
  const all = qs.map(() => 1);
  assert.deepEqual(gradeFinal(qs, all), {
    earned: 50,
    total: 50,
    score: 100,
    level: 'C1',
    passed: true,
  });
  const none = qs.map(() => null);
  assert.deepEqual(gradeFinal(qs, none), {
    earned: 0,
    total: 50,
    score: 0,
    level: 'A2',
    passed: false,
  });
  // 35 of 50 = 70% exactly: passes; 34 = 68% fails.
  const upTo = (w: number) => {
    let left = w;
    // heaviest first: 35 = all C1 (20) + all B2 (15); 34 = 20 + 12 + 2
    return [...qs]
      .reverse()
      .map((q) => {
        if (q.weight <= left) {
          left -= q.weight;
          return 1;
        }
        return 0;
      })
      .reverse();
  };
  assert.equal(gradeFinal(qs, upTo(35)).score, 70);
  assert.equal(gradeFinal(qs, upTo(35)).passed, true);
  assert.equal(gradeFinal(qs, upTo(34)).passed, false);
  assert.equal(gradeFinal(qs, upTo(34)).level, 'B2');
});

test('FR-19: 69.9-like unrounded scores — 699/1000 and 6999999/10^7 fail, 7/10 passes', () => {
  assert.equal(finalScore(699, 1000), 69.9);
  assert.equal(passesFinal(finalScore(699, 1000)), false);
  assert.equal(passesFinal(finalScore(6_999_999, 10_000_000)), false);
  assert.equal(passesFinal(finalScore(7, 10)), true);
  assert.throws(() => finalScore(1, 0), RangeError);
  assert.throws(() => finalScore(3, 2), RangeError);
});

const sheet = fc
  .array(
    fc.record({ weight: fc.integer({ min: 1, max: 5 }), correct: fc.integer({ min: 0, max: 5 }) }),
    {
      minLength: 1,
      maxLength: 20,
    },
  )
  .chain((qs) =>
    fc.tuple(
      fc.constant(qs),
      fc.array(fc.option(fc.integer({ min: 0, max: 5 }), { nil: null }), {
        minLength: qs.length,
        maxLength: qs.length,
      }),
    ),
  );

test('FR-18 property: 0 ≤ score ≤ 100, level = bands(placement-rounded score), passed ⇔ score ≥ 70', () => {
  fc.assert(
    fc.property(sheet, ([qs, answers]) => {
      const g = gradeFinal(qs, answers);
      assert.ok(g.score >= 0 && g.score <= 100);
      assert.equal(g.level, levelFor(placementScore(g.earned, g.total)));
      assert.equal(g.passed, passesFinal(g.score), 'integer test equals the unrounded comparison');
    }),
    { numRuns: 2000 },
  );
});

test('FR-18 property: the level never falls when the score rises', () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 100 }), fc.nat(), fc.nat(), (total, x, y) => {
      const [a, b] = [x % (total + 1), y % (total + 1)].sort((m, n) => m - n) as [number, number];
      const la = LEVELS.indexOf(levelFor(placementScore(a, total)));
      const lb = LEVELS.indexOf(levelFor(placementScore(b, total)));
      assert.ok(la <= lb);
    }),
  );
});

test('FR-19 property: a certificate is due iff units ≥ 7 and score ≥ 70', () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: 20 }),
      fc.double({ min: 0, max: 100, noNaN: true }),
      (u, s) => {
        assert.equal(certificateDue(u, s), u >= 7 && s >= 70);
      },
    ),
  );
});
