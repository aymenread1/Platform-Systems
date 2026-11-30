// T-12 / FR-14 (medium): the decision logic of the trainee home, pure.
// Techniques: robust BVA on the completion percentage (−1 and 11 refused, 0, 1, 9, 10 of 10, the
// rounding edges 1/3, 2/3, 199/200, 1/1000, no units); decision table of the next step (placement
// none/done × units none/some/all = 6 rules, plus "first incomplete in course order"); the phrase
// of the day (day boundary at 21:00 UTC = midnight in Riyadh, wrap-around, determinism).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  completionPercent,
  type HomeUnit,
  nextStep,
  phraseOfDayIndex,
  riyadhDay,
} from '@beh/shared';
import fc from 'fast-check';

test('FR-14: completionPercent — robust BVA on 10 units (0, 1, 9, 10 and the invalid −1, 11)', () => {
  for (const [done, pct] of [
    [0, 0],
    [1, 10],
    [2, 20],
    [5, 50],
    [9, 90],
    [10, 100],
  ] as const) {
    assert.equal(completionPercent(done, 10), pct, `${done}/10`);
  }
  assert.throws(() => completionPercent(-1, 10), RangeError);
  assert.throws(() => completionPercent(11, 10), RangeError);
  assert.throws(() => completionPercent(1.5, 10), RangeError);
  assert.throws(() => completionPercent(1, Number.NaN), RangeError);
});

test('FR-14: completionPercent — rounding half up, and never 0 or 100 unless that is the truth', () => {
  for (const [done, total, pct] of [
    [1, 3, 33],
    [2, 3, 67],
    [1, 8, 13], // 12.5 → 13
    [199, 200, 99], // 99.5 would round to 100 but one unit is missing
    [1, 1000, 1], // 0.1 would round to 0 but one unit is done
    [0, 0, 0], // no published units
    [7, 7, 100],
  ] as const) {
    assert.equal(completionPercent(done, total), pct, `${done}/${total}`);
  }
});

test('FR-14: property — percent is monotone in done, 100 only when complete, 0 only when none', () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 500 }), (total) => {
      let last = 0;
      for (let done = 0; done <= total; done++) {
        const p = completionPercent(done, total);
        assert.ok(p >= last && p >= 0 && p <= 100);
        assert.equal(p === 100, done === total);
        assert.equal(p === 0, done === 0);
        last = p;
      }
    }),
    { numRuns: 60 },
  );
});

const unit = (n: number, completed: boolean): HomeUnit => ({ id: `u${n}`, completed });
const NONE: HomeUnit[] = [];
const SOME = [unit(1, true), unit(2, false), unit(3, false)];
const ALL = [unit(1, true), unit(2, true)];

test('FR-14: nextStep decision table — placement none/done × units none/some/all', () => {
  const table: Array<[string, boolean, HomeUnit[], unknown]> = [
    ['no placement, no units', false, NONE, { kind: 'placement' }],
    ['no placement, some units done', false, SOME, { kind: 'placement' }],
    ['no placement, all units done', false, ALL, { kind: 'placement' }],
    ['placement, no units published', true, NONE, { kind: 'simulator' }],
    ['placement, some units done', true, SOME, { kind: 'unit', unitId: 'u2' }],
    ['placement, all units done', true, ALL, { kind: 'simulator' }],
  ];
  for (const [name, placed, units, expected] of table) {
    assert.deepEqual(nextStep(placed, units), expected, name);
  }
});

test('FR-14: nextStep — the first incomplete unit in course order, not the first not started', () => {
  const units = [unit(1, true), unit(2, false), unit(3, true), unit(4, false)];
  assert.deepEqual(nextStep(true, units), { kind: 'unit', unitId: 'u2' });
  assert.deepEqual(nextStep(true, [unit(1, false), unit(2, true)]), { kind: 'unit', unitId: 'u1' });
  assert.deepEqual(nextStep(true, [unit(1, true), unit(2, false)]), { kind: 'unit', unitId: 'u2' });
});

test('FR-14: phraseOfDayIndex — the Riyadh day boundary (21:00 UTC), wrap-around, no phrases', () => {
  const before = new Date('2026-12-01T20:59:59.999Z');
  const after = new Date('2026-12-01T21:00:00.000Z');
  assert.equal(riyadhDay(after), riyadhDay(before) + 1);
  assert.equal(riyadhDay(new Date('2026-12-01T00:00:00Z')), riyadhDay(before));
  assert.equal(phraseOfDayIndex(before, 50), riyadhDay(before) % 50);
  assert.equal(phraseOfDayIndex(after, 50), (riyadhDay(before) + 1) % 50);
  assert.equal(phraseOfDayIndex(before, 1), 0);
  assert.equal(phraseOfDayIndex(before, 0), null);
  assert.throws(() => phraseOfDayIndex(before, -1), RangeError);
  assert.throws(() => phraseOfDayIndex(before, 1.5), RangeError);
});

test('FR-14: property — the phrase of the day is deterministic, in range, and cycles through all', () => {
  fc.assert(
    fc.property(
      fc.date({ min: new Date('2026-01-01'), max: new Date('2040-01-01'), noInvalidDate: true }),
      fc.integer({ min: 1, max: 500 }),
      (now, count) => {
        const i = phraseOfDayIndex(now, count) as number;
        assert.equal(phraseOfDayIndex(new Date(now.getTime()), count), i);
        assert.ok(Number.isInteger(i) && i >= 0 && i < count);
      },
    ),
    { numRuns: 200 },
  );
  const seen = new Set<number>();
  for (let d = 0; d < 50; d++) {
    seen.add(phraseOfDayIndex(new Date(Date.UTC(2026, 11, 1 + d, 12)), 50) as number);
  }
  assert.equal(seen.size, 50);
});
