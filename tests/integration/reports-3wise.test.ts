// FIX-03 / FR-16 (critical, D-04): GET /reports/trainees with its six query inputs crossed 3-wise,
// robust values from the SRS (T-18 decisions):
//   page_size 9 / 10 / 11 / 55 / 99 / 100 / 101 · page 0 / 1 / 2 / 500 / 999 / 1000 / 1001 ·
//   period span (from 2026-06-14) −1 / 0 / 1 / 183 / 365 / 366 / 367 days ·
//   q '' / 't' / 'tr1' / '%' (literal) / 99 / 100 / 101 characters · sort the six columns + 'email' ·
//   dir asc / desc / 'up'.
// Why 3-wise: six variables of 7 values are 7⁵ × 3 = 50,421 requests; the array (generated here,
// deterministically: tests/unit/covering-array.ts) holds every value combination of any three of
// them in 487 requests. Paging (page × page_size), search × sort and period × sort are the known
// interactions, all pairs/triples of which are in the array.
// Oracle: 422 when any value is out of range; otherwise the page is recomputed in the test from
// the bank's rows for that period (search literal and case-insensitive over name, e-mail and
// employee number; sort column then name then id, empty values last in both directions; slice of
// the page) and must equal the API's page item for item, with the same total.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { cover3, missingTriples } from '../unit/covering-array.ts';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';
import * as r from './reports-helpers.ts';

const dbs = h.openDbs();
let server: FastifyInstance;
let w: r.World;

const N = 40;
const AT = new Date('2026-06-15T09:00:00Z'); // 12:00 in Riyadh: inside spans ≥ 1 from 06-14
const FROM = '2026-06-14';

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  await h.reset(dbs);
  server = await a.buildServer(dbs);
  w = await r.world(dbs, 2);
  const c = await r.content(dbs);
  for (let i = 0; i < N; i++) {
    const id = await r.trainee(dbs, w, w.branches[i % 2] as string, {
      name: `tr${String(i).padStart(2, '0')}`,
      email: `p${i}@wc.test`,
      employeeNo: i === 7 ? 'E%7' : i % 4 === 0 ? null : `E${i}`,
    });
    for (const u of c.units.slice(0, i % 5)) await r.complete(dbs, w.bank, id, u, AT);
    if (i % 3 === 0)
      await r.placement(dbs, w.bank, id, ['A2', 'B1', 'B2', 'C1'][i % 4] as string, AT);
    if (i % 6 === 1) await r.final(dbs, w.bank, id, ['B1', 'C1'][i % 2] as string, AT);
  }
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const dayAfter = (ymd: string, d: number) =>
  new Date(Date.parse(`${ymd}T00:00:00Z`) + d * 86_400_000).toISOString().slice(0, 10);

const VALUES = {
  page_size: [9, 10, 11, 55, 99, 100, 101],
  page: [0, 1, 2, 500, 999, 1000, 1001],
  span: [-1, 0, 1, 183, 365, 366, 367],
  q: ['', 't', 'tr1', '%', 'x'.repeat(99), 'x'.repeat(100), 'x'.repeat(101)],
  sort: ['name', 'branch', 'completion', 'average', 'before', 'after', 'email'],
  dir: ['asc', 'desc', 'up'],
};
const valid = (c: { [K in keyof typeof VALUES]: (typeof VALUES)[K][number] }) =>
  c.page_size >= 10 &&
  c.page_size <= 100 &&
  c.page >= 1 &&
  c.page <= 1000 &&
  c.span >= 0 &&
  c.span <= 366 &&
  c.q.length <= 100 &&
  c.sort !== 'email' &&
  c.dir !== 'up';

interface Row {
  id: string;
  fullName: string;
  email: string;
  employeeNo: string | null;
  branchName: string;
  completion: number | null;
  average: number | null;
  before: string | null;
  after: string | null;
}
const KEY: Record<string, keyof Row> = {
  name: 'fullName',
  branch: 'branchName',
  completion: 'completion',
  average: 'average',
  before: 'before',
  after: 'after',
};
const cmp = (x: unknown, y: unknown) => (x === y ? 0 : (x as string) < (y as string) ? -1 : 1);

/** The page as the SRS defines it, from the bank's rows of that period. */
function expectedPage(
  rows: Row[],
  q: string,
  sort: string,
  dir: string,
  page: number,
  size: number,
) {
  const needle = q.trim().toLowerCase();
  const hits = rows.filter((x) =>
    [x.fullName, x.email, x.employeeNo ?? ''].some((f) => f.toLowerCase().includes(needle)),
  );
  const k = KEY[sort] as keyof Row;
  hits.sort((x, y) => {
    const [vx, vy] = [x[k], y[k]];
    if (vx === null || vy === null) {
      if (vx !== vy) return vx === null ? 1 : -1; // empty last, whatever the direction
    } else if (vx !== vy) return dir === 'desc' ? cmp(vy, vx) : cmp(vx, vy);
    return cmp(x.fullName, y.fullName) || cmp(x.id, y.id);
  });
  return { total: hits.length, ids: hits.slice((page - 1) * size, page * size).map((x) => x.id) };
}

const byPeriod = new Map<number, Row[]>();
/** Every trainee of the bank with the measures of that period (one page of 100, sorted by name). */
async function all(span: number): Promise<Row[]> {
  let got = byPeriod.get(span);
  if (!got) {
    const url = `${r.TRAINEES}${r.qs({ from: FROM, to: dayAfter(FROM, span), page_size: 100 })}`;
    const res = await r.get(server, url, w.adminToken);
    assert.equal(res.body.total, N);
    got = res.body.items as Row[];
    byPeriod.set(span, got);
  }
  return got;
}

type Combo = ReturnType<typeof cover3<typeof VALUES>>[number];

/** One row of the array; true when it compared a non-empty page. */
async function checkCombo(i: number, c: Combo): Promise<boolean> {
  const to = dayAfter(FROM, c.span);
  const params = { ...c, span: undefined, from: FROM, to };
  const res = await r.get(server, `${r.TRAINEES}${r.qs(params)}`, w.adminToken);
  const label = `row ${i}: ${JSON.stringify({ ...c, q: `${c.q.slice(0, 5)}…(${c.q.length})` })}`;
  if (!valid(c)) {
    assert.equal(res.status, 422, label);
    return false;
  }
  assert.equal(res.status, 200, label);
  const want = expectedPage(await all(c.span), c.q, c.sort, c.dir, c.page, c.page_size);
  const got = res.body;
  assert.deepEqual(
    {
      total: got.total,
      page: got.page,
      pageSize: got.pageSize,
      ids: got.items.map((x: Row) => x.id),
    },
    { total: want.total, page: c.page, pageSize: c.page_size, ids: want.ids },
    label,
  );
  return want.ids.length > 0;
}

test('FR-16: trainee table 3-wise over page_size × page × span × q × sort × dir (487 requests) — 422 out of range, else the exact page', async () => {
  const rows = cover3(VALUES);
  const keys = Object.keys(VALUES) as Array<keyof typeof VALUES>;
  const asIdx = rows.map((c) => keys.map((k) => (VALUES[k] as unknown[]).indexOf(c[k])));
  const sizes = keys.map((k) => VALUES[k].length);
  assert.equal(missingTriples(asIdx, sizes), 0, 'every 3-way combination is requested');
  let pages = 0;
  for (const [i, c] of rows.entries()) if (await checkCombo(i, c)) pages++;
  assert.ok(pages >= 10, `${pages} non-empty pages compared`);
  // The period matters: activity on 06-15 is outside a 0-day span from 06-14 and inside a 1-day one.
  const [zero, one] = [await all(0), await all(1)];
  assert.ok(zero.every((x) => x.completion === 0 || x.completion === null));
  assert.ok(one.some((x) => (x.completion ?? 0) > 0));
});
