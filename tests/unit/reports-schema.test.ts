// T-17 / T-18 (FR-15, FR-16): the report filters at the API boundary. Real calendar dates only
// (leap days, month ends), Riyadh day edges, period span BVA 365/366/367 and order, paging BVA,
// the sort whitelist and search text; a fast-check property: every accepted period spans
// 0–366 days and its bounds are exactly (span + 1) Riyadh days apart.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  periodBounds,
  periodOk,
  REPORT_SORTS,
  reportFilterSchema,
  riyadhMidnight,
  spanDays,
  traineeQuerySchema,
} from '@beh/shared';
import fc from 'fast-check';

test('FR-16: riyadhMidnight — real dates only; 00:00 Riyadh = 21:00Z the day before', () => {
  const cases: Array<[string, string | null]> = [
    ['2026-03-01', '2026-02-28T21:00:00.000Z'],
    ['2024-02-29', '2024-02-28T21:00:00.000Z'],
    ['2026-12-31', '2026-12-30T21:00:00.000Z'],
    ['2026-01-01', '2025-12-31T21:00:00.000Z'],
    ['2025-02-29', null],
    ['2026-02-30', null],
    ['2026-04-31', null],
    ['2026-13-01', null],
    ['2026-00-10', null],
    ['2026-01-00', null],
    ['1999-12-31', null],
    ['0099-01-01', null],
    ['2026-1-01', null],
    ['2026-01-01T00:00', null],
    ['', null],
  ];
  for (const [ymd, iso] of cases)
    assert.equal(riyadhMidnight(ymd)?.toISOString() ?? null, iso, ymd);
});

test('FR-16: robust BVA — span 0/1/365/366/367 and −1 days; half and impossible periods', () => {
  const cases: Array<[string | undefined, string | undefined, boolean]> = [
    [undefined, undefined, true],
    ['2026-03-01', '2026-03-01', true],
    ['2026-03-01', '2026-03-02', true],
    ['2025-01-01', '2026-01-01', true],
    ['2025-01-01', '2026-01-02', true],
    ['2025-01-01', '2026-01-03', false],
    ['2024-01-01', '2024-12-31', true],
    ['2024-01-01', '2025-01-01', true],
    ['2024-01-01', '2025-01-02', false],
    ['2026-03-02', '2026-03-01', false],
    ['2026-03-01', undefined, false],
    [undefined, '2026-03-01', false],
    ['2026-02-30', '2026-03-01', false],
    ['2026-03-01', '2026-02-30', false],
  ];
  for (const [from, to, ok] of cases) {
    assert.equal(periodOk({ from, to }), ok, `${from} → ${to}`);
    assert.equal(reportFilterSchema.safeParse({ from, to }).success, ok, `schema ${from} → ${to}`);
  }
  assert.equal(spanDays('2025-01-01', '2026-01-02'), 366);
  assert.equal(spanDays('2026-03-02', '2026-03-01'), -1);
});

test('FR-16: periodBounds — [from 00:00, day after to 00:00) Riyadh; none → open', () => {
  assert.deepEqual(periodBounds({}), { from: null, to: null });
  const b = periodBounds({ from: '2026-03-01', to: '2026-03-31' });
  assert.equal(b.from?.toISOString(), '2026-02-28T21:00:00.000Z');
  assert.equal(b.to?.toISOString(), '2026-03-31T21:00:00.000Z');
});

test('FR-16: property — any accepted period has bounds (span + 1) days apart and span ≤ 366', () => {
  const day = fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2030, 0, 1) });
  fc.assert(
    fc.property(day, fc.integer({ min: -5, max: 400 }), (start, len) => {
      const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
      const from = ymd(start);
      const to = ymd(start + len * 86_400_000);
      const ok = periodOk({ from, to });
      assert.equal(ok, len >= 0 && len <= 366);
      if (ok) {
        const b = periodBounds({ from, to });
        assert.equal(((b.to as Date).getTime() - (b.from as Date).getTime()) / 86_400_000, len + 1);
      }
    }),
    { numRuns: 300 },
  );
});

test('FR-16: robust BVA — page_size 9/10/11/99/100/101, page 0/1/2/999/1000/1001; defaults', () => {
  const size = (v: string) => traineeQuerySchema.safeParse({ page_size: v }).success;
  const page = (v: string) => traineeQuerySchema.safeParse({ page: v }).success;
  assert.deepEqual(['9', '10', '11', '99', '100', '101'].map(size), [
    false,
    true,
    true,
    true,
    true,
    false,
  ]);
  assert.deepEqual(['0', '1', '2', '999', '1000', '1001'].map(page), [
    false,
    true,
    true,
    true,
    true,
    false,
  ]);
  for (const bad of ['', '01', '1.0', '-1', '+1', '1e2', ' 1', '١٠'])
    assert.equal(size(bad), false, bad);
  assert.deepEqual(traineeQuerySchema.parse({}), {
    sort: 'name',
    dir: 'asc',
    page: 1,
    page_size: 25,
  });
});

test('FR-16: sort and dir whitelists; search text trimmed, ≤ 100, no control characters', () => {
  for (const sort of REPORT_SORTS) assert.ok(traineeQuerySchema.safeParse({ sort }).success, sort);
  for (const sort of ['full_name', 'Name', 'name ', 'name;--', '1', '', 'completion desc']) {
    assert.equal(traineeQuerySchema.safeParse({ sort }).success, false, sort);
  }
  for (const dir of ['ASC', 'up', '', 'desc;']) {
    assert.equal(traineeQuerySchema.safeParse({ dir }).success, false, dir);
  }
  const q = (v: string) => traineeQuerySchema.safeParse({ q: v });
  assert.equal(q('x'.repeat(100)).success, true);
  assert.equal(q('x'.repeat(101)).success, false);
  assert.equal(q(`  ${'x'.repeat(100)}  `).success, true, 'trimmed before the length check');
  for (const bad of ['a\u0000b', 'a\nb', 'a\tb', '\u007f']) assert.equal(q(bad).success, false);
  assert.equal(q("' or 1=1 --").success, true, 'SQL text is data, never code');
  assert.equal(traineeQuerySchema.safeParse({ extra: '1' }).success, false);
  assert.equal(traineeQuerySchema.safeParse({ branch: 'x' }).success, false);
});
