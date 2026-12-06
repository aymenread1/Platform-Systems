// T-17 / T-18 (FR-15, FR-16 UI): the report clients against a fake fetch (URL with only the set
// filters, a malformed answer → server), the period check in the browser, sort toggling, bar
// lengths (0 when every count is 0, never NaN), percent text isolated for Arabic, alert reasons
// and page counts at their boundaries.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FetchLike } from '../../apps/web/src/lib/api.ts';
import * as rep from '../../apps/web/src/lib/reports.ts';

const ID = '00000000-0000-4000-8000-000000000001';
const LEVELS = { A2: 1, B1: 0, B2: 0, C1: 0, none: 0 };
const SUMMARY = {
  branches: [{ id: ID, name: 'الفرع', archived: false }],
  trainees: 1,
  completion: 50,
  average: null,
  levels: { before: LEVELS, after: { ...LEVELS, A2: 0, none: 1 } },
  laggards: { total: 0, items: [] },
};
const PAGE = { items: [], total: 0, page: 1, pageSize: 25 };

function fake(status: number, body: unknown) {
  const urls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    urls.push(url);
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
    });
  };
  return { urls, fetchImpl };
}

test('FR-15/FR-16: clients — only the set filters are sent; table query complete; malformed → server', async () => {
  const s = fake(200, SUMMARY);
  assert.ok((await rep.loadSummary(rep.NO_REPORT_FILTER, s.fetchImpl)).ok);
  const f = { branch: ID, from: '2026-01-01', to: '2026-01-31' };
  await rep.loadSummary(f, s.fetchImpl);
  await rep.loadSummary({ ...f, to: '' }, s.fetchImpl);
  assert.deepEqual(s.urls, [
    '/api/v1/reports/summary',
    `/api/v1/reports/summary?branch=${ID}&from=2026-01-01&to=2026-01-31`,
    `/api/v1/reports/summary?branch=${ID}`,
  ]);
  const t = fake(200, PAGE);
  const state = {
    ...rep.FIRST_TABLE,
    q: `  ${'س'.repeat(120)}  `,
    sort: 'average' as const,
    dir: 'desc' as const,
  };
  assert.ok((await rep.loadTrainees(rep.NO_REPORT_FILTER, state, t.fetchImpl)).ok);
  const url = new URL(`http://x${t.urls[0]}`);
  assert.equal(url.pathname, '/api/v1/reports/trainees');
  assert.equal(url.searchParams.get('q'), 'س'.repeat(100));
  assert.deepEqual(
    ['sort', 'dir', 'page', 'page_size'].map((k) => url.searchParams.get(k)),
    ['average', 'desc', '1', '25'],
  );
  assert.equal(
    new URLSearchParams(rep.tableParams(rep.NO_REPORT_FILTER, rep.FIRST_TABLE)).has('q'),
    false,
  );
  const bad = await rep.loadSummary(
    rep.NO_REPORT_FILTER,
    fake(200, { ...SUMMARY, trainees: -1 }).fetchImpl,
  );
  assert.deepEqual(bad, { ok: false, error: { kind: 'server' } });
  const denied = await rep.loadTrainees(
    rep.NO_REPORT_FILTER,
    rep.FIRST_TABLE,
    fake(404, {}).fetchImpl,
  );
  assert.deepEqual(denied, { ok: false, error: { kind: 'notFound' } });
});

test('FR-16: periodError — empty or whole and valid → none; half, reversed or 367 days → message', () => {
  const e = (from: string, to: string) => rep.periodError({ branch: '', from, to });
  assert.equal(e('', ''), '');
  assert.equal(e('2025-01-01', '2026-01-02'), '');
  assert.match(e('2026-01-01', ''), /معًا/);
  assert.match(e('', '2026-01-01'), /معًا/);
  assert.match(e('2026-01-02', '2026-01-01'), /366/);
  assert.match(e('2025-01-01', '2026-01-03'), /366/);
});

test('FR-16: nextSort — a new column starts ascending; the same one flips; back to page 1', () => {
  const t = { ...rep.FIRST_TABLE, page: 4 };
  assert.deepEqual(rep.nextSort(t, 'completion'), {
    ...t,
    sort: 'completion',
    dir: 'asc',
    page: 1,
  });
  const once = rep.nextSort(rep.FIRST_TABLE, 'name');
  assert.equal(once.dir, 'desc');
  assert.equal(rep.nextSort(once, 'name').dir, 'asc');
  assert.equal(rep.nextSort(once, 'branch').dir, 'asc');
});

test('FR-15: bars, percent text, reasons and page counts at their boundaries', () => {
  assert.deepEqual(
    [rep.barPercent(0, 0), rep.barPercent(0, 5), rep.barPercent(5, 5), rep.barPercent(1, 3)],
    [0, 0, 100, 33],
  );
  assert.equal(rep.barPercent(3, -1), 0);
  assert.equal(rep.pctText(null), '—');
  assert.equal(rep.pctText(0), '⁦0%⁩');
  assert.equal(rep.pctText(45.5), '⁦45.5%⁩');
  assert.deepEqual(rep.reasons({ lowCompletion: false, lowAverage: false }), []);
  assert.deepEqual(rep.reasons({ lowCompletion: true, lowAverage: true }), [
    'إكمال أقل من ⁦50%⁩',
    'متوسط أقل من ⁦70%⁩',
  ]);
  assert.deepEqual(
    [
      rep.pageCount(0, 10),
      rep.pageCount(1, 10),
      rep.pageCount(10, 10),
      rep.pageCount(11, 10),
      rep.pageCount(100, 100),
    ],
    [1, 1, 1, 2, 1],
  );
  assert.deepEqual(
    rep.LEVEL_ROWS.map(([k]) => k),
    ['A2', 'B1', 'B2', 'C1', 'none'],
  );
});
