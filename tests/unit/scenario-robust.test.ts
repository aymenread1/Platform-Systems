// FIX-04 / gate D-19 (QUALITY ب: robust worst case 7ⁿ) FR-11 (critical): out-of-domain values
// crossed with each other and with valid ones, not one at a time.
// - scenarioPercent(points, steps): 7 × 7 = 49 — steps {0, 1, 2, 10, 19, 20, 21} × points
//   {−1, 0, 1, steps, 2·steps − 1, 2·steps, 2·steps + 1}; the answer is the exact oracle inside the
//   domain and a RangeError outside it (steps ≥ 1; 0 ≤ points ≤ 2·steps, integers).
// - gradeRun over a 4-step run: 7⁴ = 2,401 — each step's pick is one of grade 2, 1, 0 (valid), or
//   missing, another step's option, an unknown id, a malformed id (out of domain); any
//   out-of-domain pick refuses the whole run, otherwise points, percent and feedback are exact.
// - the run submission and step check bodies: 7 × 7 = 49 — idemKey × runId each a valid id, a
//   second valid id, an empty string, a non-id, a non-hex id, a number, null — plus a missing key
//   and an extra key; only valid × valid passes.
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

/** Round half up of 100·points / (2·steps), exactly (no floating point). */
function oracle(points: number, steps: number): number {
  const num = 100 * points;
  const den = 2 * steps;
  const q = Math.floor(num / den);
  return 2 * (num - q * den) >= den ? q + 1 : q;
}

test('FR-11: robust worst case 7×7 — steps {0,1,2,10,19,20,21} × points {−1, 0, 1, n, 2n−1, 2n, 2n+1}', () => {
  let cells = 0;
  let refused = 0;
  for (const steps of [0, 1, 2, 10, 19, 20, 21]) {
    for (const points of [-1, 0, 1, steps, 2 * steps - 1, 2 * steps, 2 * steps + 1]) {
      cells++;
      const inDomain = steps >= 1 && points >= 0 && points <= 2 * steps;
      if (inDomain) {
        const got = scenarioPercent(points, steps);
        assert.equal(got, oracle(points, steps), `${points}/${steps}`);
        assert.ok(got >= 0 && got <= 100);
      } else {
        refused++;
        assert.throws(() => scenarioPercent(points, steps), RangeError, `${points}/${steps}`);
      }
    }
  }
  assert.equal(cells, 49);
  // steps 0: all 7; steps ≥ 1: −1 and 2n+1 (and 2n−1 = −1 when n = 0 is already counted).
  assert.equal(refused, 7 + 6 * 2);
});

test('FR-11: robust worst case — non-integer and non-finite inputs crossed on both sides', () => {
  const odd = [0.5, -0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53];
  for (const steps of [...odd, 4]) {
    for (const points of [...odd, 4]) {
      if (steps === 4 && points === 4) continue;
      assert.throws(() => scenarioPercent(points, steps), RangeError, `${points}/${steps}`);
    }
  }
  assert.equal(scenarioPercent(4, 4), 50);
});

const id = (s: number, g: number) => `00000000-0000-4000-8000-0000000${s}00${g}0`;
const STEPS: KeyStep[] = [1, 2, 3, 4].map((s) => ({
  id: id(s, 9),
  options: ([2, 1, 0] as Grade[]).map((g) => ({
    id: id(s, g),
    grade: g,
    feedback_ar: `ت${s}${g}`,
  })),
}));

/** The 7 pick classes of a step: grades 2, 1, 0, then 4 out-of-domain picks. */
const PICKS = ['g2', 'g1', 'g0', 'missing', 'otherStep', 'unknown', 'malformed'] as const;
type Pick = (typeof PICKS)[number];

function pickFor(step: number, p: Pick): string | undefined {
  switch (p) {
    case 'g2':
      return id(step, 2);
    case 'g1':
      return id(step, 1);
    case 'g0':
      return id(step, 0);
    case 'missing':
      return undefined;
    case 'otherStep':
      return id((step % 4) + 1, 2);
    case 'unknown':
      return '00000000-0000-4000-8000-00000000dead';
    case 'malformed':
      return "' or 1=1 --";
  }
}

test('FR-11: robust worst case 7⁴ = 2,401 — every mix of valid and out-of-domain picks of a 4-step run', () => {
  let graded = 0;
  for (let k = 0; k < 7 ** 4; k++) {
    const row = [0, 1, 2, 3].map((i) => PICKS[Math.floor(k / 7 ** i) % 7] as Pick);
    const picks = new Map<string, string>();
    for (const [i, p] of row.entries()) {
      const v = pickFor(i + 1, p);
      if (v !== undefined) picks.set(STEPS[i]?.id as string, v);
    }
    const valid = row.every((p) => p === 'g2' || p === 'g1' || p === 'g0');
    if (!valid) {
      assert.throws(() => gradeRun(STEPS, picks), RangeError, row.join(','));
      continue;
    }
    graded++;
    const grades = row.map((p) => Number(p.slice(1)));
    const points = grades.reduce((a, g) => a + g, 0);
    const r = gradeRun(STEPS, picks);
    assert.deepEqual(
      [r.points, r.maxPoints, r.percent],
      [points, 8, oracle(points, 4)],
      row.join(','),
    );
    assert.deepEqual(
      r.steps.map((x) => x.feedback_ar),
      grades.map((g, i) => `ت${i + 1}${g}`),
    );
  }
  assert.equal(graded, 3 ** 4, 'exactly the 81 all-valid rows are graded');
});

const ID_CLASSES: ReadonlyArray<[string, unknown, boolean]> = [
  ['valid', '8b0f8c1e-3a4b-4c5d-9e6f-7a8b9c0d1e2f', true],
  ['valid2', '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f', true],
  ['empty', '', false],
  ['text', 'not-a-uuid', false],
  ['nonHex', 'zzzzzzzz-zzzz-4zzz-8zzz-zzzzzzzzzzzz', false],
  ['number', 42, false],
  ['null', null, false],
];

test('FR-11: robust worst case 7×7 — idemKey × runId of a run submission; only valid × valid passes', () => {
  let cells = 0;
  for (const [kName, idemKey, kOk] of ID_CLASSES) {
    for (const [rName, runId, rOk] of ID_CLASSES) {
      cells++;
      const ok = scenarioSubmitSchema.safeParse({ idemKey, runId }).success;
      assert.equal(ok, kOk && rOk, `${kName} × ${rName}`);
    }
  }
  assert.equal(cells, 49);
  const good = ID_CLASSES[0]?.[1];
  for (const body of [{ idemKey: good }, { runId: good }, { idemKey: good, runId: good, x: 1 }]) {
    assert.equal(scenarioSubmitSchema.safeParse(body).success, false, JSON.stringify(body));
  }
  for (const [name, optionId, ok] of ID_CLASSES) {
    assert.equal(stepCheckSchema.safeParse({ optionId }).success, ok, `optionId ${name}`);
  }
  assert.equal(stepCheckSchema.safeParse({ optionId: good, grade: 2 }).success, false);
});
