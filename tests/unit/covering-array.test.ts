// FIX-02 / FIX-03 (QUALITY ب, FR-04 / FR-07 / FR-16 / FR-17): the 3-wise generator the worst-case
// tables rely on — every 3-way combination is in some row (checked against an independent brute
// force), it is deterministic, much smaller than the full product, and refuses < 3 variables.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
import { cover3, coveringArray3, missingTriples } from './covering-array.ts';

/** Brute force: every (i<j<l, a, b, c) is in some row. O(rows · k³ · v³). */
function bruteCovers(rows: number[][], sizes: number[]): boolean {
  const k = sizes.length;
  for (let i = 0; i < k; i++)
    for (let j = i + 1; j < k; j++)
      for (let l = j + 1; l < k; l++)
        for (let a = 0; a < (sizes[i] as number); a++)
          for (let b = 0; b < (sizes[j] as number); b++)
            for (let c = 0; c < (sizes[l] as number); c++)
              if (!rows.some((r) => r[i] === a && r[j] === b && r[l] === c)) return false;
  return true;
}

test('FR-07 / FR-16 / FR-17: covering array — any sizes 3..6 variables of 1..5 values: every triple covered, values in range', () => {
  fc.assert(
    fc.property(
      fc.array(fc.integer({ min: 1, max: 5 }), { minLength: 3, maxLength: 6 }),
      (sizes) => {
        const rows = coveringArray3(sizes);
        assert.ok(rows.every((r) => r.every((v, p) => v >= 0 && v < (sizes[p] as number))));
        assert.equal(missingTriples(rows, sizes), 0);
        assert.ok(bruteCovers(rows, sizes));
        assert.deepEqual(coveringArray3(sizes), rows, 'deterministic');
      },
    ),
    { numRuns: 60 },
  );
});

test('FR-16: covering array — 7^5 × 3 (FR-16 shape) is covered with far fewer rows than the product', () => {
  const sizes = [7, 7, 7, 7, 7, 3];
  const rows = coveringArray3(sizes);
  assert.equal(missingTriples(rows, sizes), 0);
  assert.ok(rows.length >= 343, 'at least v³ rows');
  assert.ok(rows.length < (7 ** 5 * 3) / 50, `${rows.length} rows`);
  assert.equal(missingTriples(rows.slice(1), sizes) > 0, true, 'no row is redundant at the start');
});

test('FR-07: covering array — named values, and fewer than 3 variables is refused', () => {
  const rows = cover3({ a: [1, 2], b: ['x', 'y'], c: [true, false] });
  assert.equal(rows.length, 8, '2³ is its own covering array');
  assert.deepEqual(rows[0], { a: 1, b: 'x', c: true });
  assert.throws(() => coveringArray3([3, 3]));
  assert.throws(() => coveringArray3([3, 0, 3]));
});
