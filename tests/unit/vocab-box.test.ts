// T-10 / FR-10 (medium): the box rule and the next-card choice.
// Techniques: robust BVA on the box (−1, 0, 1, 2, 3, 4 and non-integers) × answer as a decision
// table; fast-check: for any sequence of answers the box stays in [0, 3] and equals a reference
// model (trailing run of «أعرفها» capped at 3); next card: table of tie-breaks plus a property
// (the chosen card has the lowest box among the others, and is never the card rated last unless
// it is alone).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type CardState, nextBox, pickNext, vocabRateSchema } from '@beh/shared';
import fc from 'fast-check';

test('FR-10: decision table box × answer with robust BVA — invalid boxes throw', () => {
  const table: Array<[number, boolean, number | 'throws']> = [
    [-1, true, 'throws'],
    [-1, false, 'throws'],
    [0, true, 1],
    [0, false, 0],
    [1, true, 2],
    [1, false, 0],
    [2, true, 3],
    [2, false, 0],
    [3, true, 3],
    [3, false, 0],
    [4, true, 'throws'],
    [4, false, 'throws'],
    [1.5, true, 'throws'],
    [Number.NaN, false, 'throws'],
  ];
  for (const [box, known, want] of table) {
    if (want === 'throws') assert.throws(() => nextBox(box, known), RangeError, `${box}`);
    else assert.equal(nextBox(box, known), want, `${box} ${known}`);
  }
});

/** Reference model: the length of the trailing run of «أعرفها», capped at 3. */
function model(answers: readonly boolean[]): number {
  let run = 0;
  for (const known of answers) run = known ? run + 1 : 0;
  return Math.min(run, 3);
}

test('FR-10: property — for any sequence of answers the box is in [0, 3] and equals the model', () => {
  fc.assert(
    fc.property(fc.array(fc.boolean(), { maxLength: 50 }), (answers) => {
      let box = 0;
      for (const [i, known] of answers.entries()) {
        box = nextBox(box, known);
        assert.ok(box >= 0 && box <= 3);
        assert.equal(box, model(answers.slice(0, i + 1)));
      }
    }),
    { numRuns: 500 },
  );
});

test('FR-10: the rating body is exactly {known: boolean}', () => {
  const cases: Array<[unknown, boolean]> = [
    [{ known: true }, true],
    [{ known: false }, true],
    [{}, false],
    [{ known: 'true' }, false],
    [{ known: true, box: 3 }, false],
    [true, false],
  ];
  for (const [body, ok] of cases) {
    assert.equal(vocabRateSchema.safeParse(body).success, ok, JSON.stringify(body));
  }
});

const c = (id: string, box: number, reviewedAt: number | null, position: number): CardState => ({
  id,
  box,
  reviewedAt,
  position,
});

test('FR-10: next card — lowest box, then least recently reviewed, then position; skips the last rated', () => {
  const cases: Array<[string, CardState[], string | null]> = [
    ['empty deck', [], null],
    ['one card, even if just rated', [c('a', 2, 5, 1)], 'a'],
    ['all new: first position', [c('b', 0, null, 2), c('a', 0, null, 1)], 'a'],
    ['lower box wins', [c('a', 2, null, 1), c('b', 1, 1, 2), c('z', 3, 5, 0)], 'b'],
    ['never rated before rated', [c('a', 0, 1, 1), c('b', 0, null, 2), c('c', 1, 2, 3)], 'b'],
    ['least recently reviewed', [c('a', 1, 30, 1), c('b', 1, 10, 2), c('c', 1, 20, 3)], 'b'],
    ['last rated is skipped', [c('a', 0, 50, 1), c('b', 2, 10, 2)], 'b'],
    ['same position: id order', [c('y', 1, null, 1), c('x', 1, null, 1), c('w', 3, 9, 4)], 'x'],
    ['equal times: first seen is last', [c('a', 0, 7, 1), c('b', 0, 7, 2), c('c', 1, 1, 3)], 'b'],
  ];
  for (const [name, cards, want] of cases) assert.equal(pickNext(cards), want, name);
});

test('FR-10: property — the next card has the lowest box among the eligible and is never the last rated', () => {
  const card = fc.record({
    box: fc.integer({ min: 0, max: 3 }),
    reviewedAt: fc.option(fc.integer({ min: 0, max: 1000 }), { nil: null }),
  });
  fc.assert(
    fc.property(fc.array(card, { minLength: 1, maxLength: 40 }), (raw) => {
      const cards = raw.map((x, i) => c(`t${String(i).padStart(2, '0')}`, x.box, x.reviewedAt, i));
      const id = pickNext(cards);
      const picked = cards.find((x) => x.id === id) as CardState;
      const times = cards.map((x) => x.reviewedAt ?? -1);
      const latest = Math.max(...times);
      const last = latest >= 0 ? cards[times.indexOf(latest)] : undefined;
      const eligible = cards.length > 1 ? cards.filter((x) => x !== last) : cards;
      assert.ok(eligible.includes(picked));
      assert.equal(picked.box, Math.min(...eligible.map((x) => x.box)));
    }),
    { numRuns: 500 },
  );
});
