// T-09 / FR-09 (critical): the «وحدة مكتملة» rule and quiz grading, pure functions in
// packages/shared.
// Techniques:
// - BVA on the threshold of the real 3-question quiz (0/3, 1/3 below; 2/3, 3/3 at and above) and on
//   ⌈2n/3⌉ for n = 1…20 against an integer oracle (3·right ≥ 2·total).
// - Robust worst case 7² over (right × total), each at min−1, min, min+1, nominal, max−1, max,
//   max+1 (49 cases): out-of-range inputs throw RangeError, the rest match the oracle.
// - Worst case 5³ over a 3-question sheet (each answer one of 5 option indexes: 0, 1, 2, 3, 5 —
//   right, wrong, and indexes beyond the options; 125 sheets) graded against the oracle.
// - fast-check: right ≤ total; folding any sequence of attempts gives a completion that never goes
//   back to false; adding a right answer never turns a pass into a fail.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  completionThreshold,
  gradeQuiz,
  passesQuiz,
  quizResultSchema,
  quizSubmitSchema,
  UNIT_QUIZ_MAX,
  unitDetailSchema,
} from '@beh/shared';
import fc from 'fast-check';

const oracle = (right: number, total: number) => 3 * right >= 2 * total;

test('FR-09: acceptance — 3 questions: 0/3, 1/3 not completed; 2/3, 3/3 completed', () => {
  assert.equal(completionThreshold(3), 2);
  assert.deepEqual(
    [0, 1, 2, 3].map((r) => passesQuiz(r, 3)),
    [false, false, true, true],
  );
});

test('FR-09: threshold ⌈2n/3⌉ for every quiz size 1…20, with the pass just at and below it', () => {
  const expected = [1, 2, 2, 3, 4, 4, 5, 6, 6, 7, 8, 8, 9, 10, 10, 11, 12, 12, 13, 14];
  for (let n = 1; n <= UNIT_QUIZ_MAX; n++) {
    const need = completionThreshold(n);
    assert.equal(need, expected[n - 1], `n=${n}`);
    assert.equal(need, Math.ceil((2 * n) / 3), `n=${n}`);
    assert.equal(passesQuiz(need, n), true, `n=${n}`);
    assert.equal(passesQuiz(need - 1, n), false, `n=${n}`);
  }
});

test('FR-09: robust worst case 7² over right × total — 49 cases against the oracle', () => {
  const totals = [0, 1, 2, 10, 19, 20, 21];
  let cases = 0;
  for (const total of totals) {
    for (const right of [-1, 0, 1, Math.floor(total / 2), total - 1, total, total + 1]) {
      cases++;
      const bad = total < 1 || right < 0 || right > total;
      if (bad) assert.throws(() => passesQuiz(right, total), RangeError, `${right}/${total}`);
      else assert.equal(passesQuiz(right, total), oracle(right, total), `${right}/${total}`);
    }
  }
  assert.equal(cases, 49);
  assert.throws(() => completionThreshold(1.5), RangeError);
  assert.throws(() => passesQuiz(1.5, 3), RangeError);
});

test('FR-09: worst case 5³ — every 3-answer sheet graded right, corrections complete', () => {
  const qs = [
    { id: 'a', correct: 0 },
    { id: 'b', correct: 2 },
    { id: 'c', correct: 1 },
  ];
  const values = [0, 1, 2, 3, 5];
  let sheets = 0;
  for (const x of values) {
    for (const y of values) {
      for (const z of values) {
        const picks = [x, y, z];
        const g = gradeQuiz(qs, new Map(qs.map((q, i) => [q.id, picks[i] as number])));
        const right = qs.filter((q, i) => picks[i] === q.correct).length;
        assert.deepEqual([g.right, g.total], [right, 3]);
        assert.deepEqual(
          g.corrections,
          qs.map((q, i) => ({ questionId: q.id, chosen: picks[i], rightIndex: q.correct })),
        );
        assert.equal(passesQuiz(g.right, g.total), right >= 2);
        sheets++;
      }
    }
  }
  assert.equal(sheets, 125);
  // A question missing from the map counts as wrong (chosen −1); the caller never lets it happen.
  assert.equal(gradeQuiz(qs, new Map()).right, 0);
});

test('FR-09: property — right ≤ total; completion over any attempt sequence is monotonic', () => {
  fc.assert(
    fc.property(
      fc
        .integer({ min: 1, max: UNIT_QUIZ_MAX })
        .chain((total) =>
          fc.tuple(
            fc.constant(total),
            fc.array(fc.integer({ min: 0, max: total }), { minLength: 1, maxLength: 20 }),
          ),
        ),
      ([total, seq]) => {
        let completed = false;
        for (const right of seq) {
          assert.ok(right <= total);
          const next: boolean = completed || passesQuiz(right, total);
          assert.ok(!completed || next);
          completed = next;
        }
        assert.equal(
          completed,
          seq.some((r) => oracle(r, total)),
        );
      },
    ),
  );
});

test('FR-09: property — one more right answer never turns a pass into a fail', () => {
  fc.assert(
    fc.property(
      fc
        .integer({ min: 1, max: UNIT_QUIZ_MAX })
        .chain((t) => fc.tuple(fc.constant(t), fc.integer({ min: 0, max: t - 1 }))),
      ([total, right]) => !passesQuiz(right, total) || passesQuiz(right + 1, total),
    ),
  );
});

test('FR-09: API shapes — submit bounds 1…20 answers; detail has no answer field; result strict', () => {
  const a = { questionId: '0b7e3c1a-5d2f-4a6b-8c9d-1e2f3a4b5c6d', version: 1, answerIndex: 0 };
  const key = '1b7e3c1a-5d2f-4a6b-8c9d-1e2f3a4b5c6d';
  const table: Array<[number, boolean]> = [
    [0, false],
    [1, true],
    [2, true],
    [19, true],
    [20, true],
    [21, false],
  ];
  for (const [n, ok] of table) {
    const parsed = quizSubmitSchema.safeParse({ idemKey: key, answers: Array(n).fill(a) });
    assert.equal(parsed.success, ok, String(n));
  }
  const q = { id: a.questionId, version: 1, text: 'Q?', options: ['x', 'y'], correct: 0 };
  assert.equal(unitDetailSchema.shape.questions.element.safeParse(q).success, false);
  const r = {
    id: key,
    unitId: key,
    right: 3,
    total: 3,
    passed: true,
    completed: true,
    corrections: [],
    at: new Date(0).toISOString(),
  };
  assert.equal(quizResultSchema.safeParse(r).success, true);
  assert.equal(quizResultSchema.safeParse({ ...r, extra: 1 }).success, false);
});
