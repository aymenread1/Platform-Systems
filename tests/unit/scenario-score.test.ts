// T-11 / FR-11 (critical): A-08 scoring of a simulator run.
// Techniques: BVA on the rounding of percent = points ÷ (2 × steps) × 100 (x.5 rounds up: 12.5 → 13,
// 37.5 → 38, 62.5 → 63, 87.5 → 88; just below and above .5 for 3 and 6 steps), robust BVA on the
// inputs (steps 0, points −1 and 2n + 1, non-integers → RangeError); worst case 3⁴ = 81 grade
// combinations of a 4-step run against an exact rational oracle; an exhaustive check for 1–20 steps;
// fast-check: 0 ≤ percent ≤ 100, and improving one pick never lowers the percent.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type Grade,
  gradeRun,
  type KeyStep,
  scenarioPercent,
  scenarioSubmitSchema,
  stepCheckSchema,
} from '@beh/shared';
import fc from 'fast-check';

/** Exact oracle: round half up of 100p / 2n using BigInt-free rational comparison. */
function oracle(points: number, steps: number): number {
  const num = 100 * points;
  const den = 2 * steps;
  const q = Math.floor(num / den);
  // remainder × 2 ≥ den ⇔ the fraction part ≥ ½
  return 2 * (num - q * den) >= den ? q + 1 : q;
}

test('FR-11: BVA on the rounding — x.5 rounds up, just below .5 rounds down', () => {
  const table: Array<[number, number, number]> = [
    [0, 4, 0],
    [1, 4, 13], // 12.5
    [3, 4, 38], // 37.5
    [4, 4, 50],
    [5, 4, 63], // 62.5
    [7, 4, 88], // 87.5
    [8, 4, 100],
    [1, 3, 17], // 16.67
    [2, 3, 33], // 33.33
    [3, 3, 50],
    [5, 6, 42], // 41.67
    [1, 20, 3], // 2.5
    [39, 20, 98], // 97.5
    [1, 1, 50],
    [2, 1, 100],
  ];
  for (const [points, steps, want] of table) {
    assert.equal(scenarioPercent(points, steps), want, `${points}/${2 * steps}`);
  }
});

test('FR-11: robust BVA on the inputs — impossible steps or points throw RangeError', () => {
  const bad: Array<[number, number]> = [
    [0, 0],
    [0, -1],
    [-1, 4],
    [9, 4],
    [1.5, 4],
    [1, 2.5],
    [Number.NaN, 4],
  ];
  for (const [points, steps] of bad) {
    assert.throws(() => scenarioPercent(points, steps), RangeError, `${points}/${steps}`);
  }
});

test('FR-11: exhaustive 1–20 steps × every points value matches the exact oracle', () => {
  let n = 0;
  for (let steps = 1; steps <= 20; steps++) {
    for (let points = 0; points <= 2 * steps; points++) {
      assert.equal(scenarioPercent(points, steps), oracle(points, steps), `${points}/${steps}`);
      n++;
    }
  }
  assert.equal(n, 440);
});

const ids = (s: number, g: number) => `00000000-0000-4000-8000-00000000${s}00${g}`;
const STEPS: KeyStep[] = [1, 2, 3, 4].map((s) => ({
  id: ids(s, 9),
  options: ([2, 1, 0] as Grade[]).map((g) => ({ id: ids(s, g), grade: g, feedback_ar: `ت${g}` })),
}));

test('FR-11: worst case 3⁴ = 81 grade combinations of a 4-step run against the oracle', () => {
  const seen = new Set<string>();
  for (let k = 0; k < 81; k++) {
    const grades = [0, 1, 2, 3].map((i) => (Math.floor(k / 3 ** i) % 3) as Grade);
    const picks = new Map(STEPS.map((s, i) => [s.id, ids(i + 1, grades[i] as number)]));
    const r = gradeRun(STEPS, picks);
    const points = grades.reduce<number>((a, g) => a + g, 0);
    assert.equal(r.points, points);
    assert.equal(r.maxPoints, 8);
    assert.equal(r.percent, oracle(points, 4));
    assert.deepEqual(
      r.steps.map((x) => [x.grade, x.feedback_ar]),
      grades.map((g) => [g, `ت${g}`]),
    );
    seen.add(grades.join(''));
  }
  assert.equal(seen.size, 81);
  // Acceptance: all excellent 100%, all wrong 0%.
  const all = (g: Grade) => new Map(STEPS.map((s, i) => [s.id, ids(i + 1, g)]));
  assert.equal(gradeRun(STEPS, all(2)).percent, 100);
  assert.equal(gradeRun(STEPS, all(0)).percent, 0);
});

test('FR-11: gradeRun refuses a run with a step left unpicked or an option of another step', () => {
  const picks = new Map(STEPS.map((s, i) => [s.id, ids(i + 1, 2)]));
  picks.delete(STEPS[3]?.id as string);
  assert.throws(() => gradeRun(STEPS, picks), RangeError);
  picks.set(STEPS[3]?.id as string, ids(1, 2));
  assert.throws(() => gradeRun(STEPS, picks), RangeError);
});

test('FR-11: property — 0 ≤ percent ≤ 100 and improving one pick never lowers it', () => {
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom<Grade>(0, 1, 2), { minLength: 1, maxLength: 20 }),
      fc.nat(),
      (grades, at) => {
        const points = grades.reduce<number>((a, g) => a + g, 0);
        const p = scenarioPercent(points, grades.length);
        assert.ok(p >= 0 && p <= 100);
        const i = at % grades.length;
        if (grades[i] === 2) return;
        assert.ok(scenarioPercent(points + 1, grades.length) >= p);
      },
    ),
    { numRuns: 1000 },
  );
});

test('FR-11: request bodies — picks 1–20 of {stepId, version ≥ 1, optionId}; check {version, optionId}', () => {
  const pick = { stepId: ids(1, 9), version: 1, optionId: ids(1, 2) };
  const key = ids(9, 9);
  const cases: Array<[unknown, boolean]> = [
    [{ idemKey: key, picks: [pick] }, true],
    [{ idemKey: key, picks: Array.from({ length: 20 }, () => pick) }, true],
    [{ idemKey: key, picks: Array.from({ length: 21 }, () => pick) }, false],
    [{ idemKey: key, picks: [] }, false],
    [{ idemKey: key, picks: [{ ...pick, version: 0 }] }, false],
    [{ idemKey: key, picks: [{ ...pick, grade: 2 }] }, false],
    [{ idemKey: 'k', picks: [pick] }, false],
  ];
  for (const [body, ok] of cases) assert.equal(scenarioSubmitSchema.safeParse(body).success, ok);
  assert.ok(stepCheckSchema.safeParse({ version: 1, optionId: ids(1, 1) }).success);
  assert.ok(!stepCheckSchema.safeParse({ version: 1, optionId: 'x' }).success);
  assert.ok(!stepCheckSchema.safeParse({ optionId: ids(1, 1) }).success);
});
