// T-18 / NFR-02 + NFR-04 (critical): the reports at the largest per-bank size — 10,000 users and
// 500,000 test attempts in one bank — answer with p95 < 300 ms, measured through the full HTTP
// path (session, bank transaction, both queries, JSON): 50 sequential calls per endpoint, then
// 50 more in waves of 10 concurrent (the app's pool size), mixing roles, filters and sorts.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';
import * as r from './reports-helpers.ts';
import { branchStats, type PerfBank, restoreBranchStats, seedPerf } from './reports-perf-seed.ts';

const dbs = h.openDbs();
let server: FastifyInstance;
let bank: PerfBank;
let admin: string;
let manager: string;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  await h.reset(dbs);
  bank = await seedPerf(dbs);
  admin = await a.sessionFor(dbs, bank.admin, bank.id);
  manager = await a.sessionFor(dbs, bank.manager, bank.id);
  server = await a.buildServer(dbs);
});
after(async () => {
  await restoreBranchStats(dbs);
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const p95 = (ms: number[]) => [...ms].sort((x, y) => x - y)[Math.ceil(ms.length * 0.95) - 1] ?? 0;

async function timed(url: string, token: string): Promise<number> {
  const start = performance.now();
  const res = await a.call(server, 'GET', url, token);
  const ms = performance.now() - start;
  assert.equal(res.statusCode, 200, url);
  return ms;
}

const SUMMARIES: Array<[string, () => string]> = [
  [r.SUMMARY, () => admin],
  [`${r.SUMMARY}?from=2026-03-01&to=2026-08-31`, () => admin],
  [r.SUMMARY, () => manager],
];
const LISTS: Array<[string, () => string]> = [
  [`${r.TRAINEES}?sort=completion&dir=asc&page_size=100`, () => admin],
  [`${r.TRAINEES}?sort=average&dir=desc&page=50`, () => admin],
  [`${r.TRAINEES}?q=${encodeURIComponent('موظف 12')}&sort=branch`, () => admin],
  [`${r.TRAINEES}?from=2026-01-01&to=2026-12-31&sort=before`, () => manager],
];

async function measure(calls: Array<[string, () => string]>, label: string) {
  // 022: measured with `branches` never analyzed (the plan used to turn quadratic: 1.4 s, 2.6 s × 10).
  assert.ok((await branchStats(dbs)) < 0, 'branches has no statistics');
  for (const [url, token] of calls) await timed(url, token()); // warm the pool and plan caches
  const seq: number[] = [];
  for (let i = 0; i < 50; i++) {
    const [url, token] = calls[i % calls.length] as [string, () => string];
    seq.push(await timed(url, token()));
  }
  const conc: number[] = [];
  for (let wave = 0; wave < 5; wave++) {
    const batch = Array.from({ length: 10 }, (_, i) => calls[(wave + i) % calls.length]);
    conc.push(...(await Promise.all(batch.map((c) => timed(c?.[0] ?? '', c?.[1]() ?? '')))));
  }
  const out = { sequentialP95: Math.round(p95(seq)), concurrentP95: Math.round(p95(conc)) };
  console.log(`NFR-04 ${label}: ${JSON.stringify(out)} ms`);
  return out;
}

test('NFR-02/NFR-04: the bank has 10,000 users and 500,000 attempts; the summary is complete', async () => {
  const [n] = await h.unrestricted(
    dbs,
    ['quiz_attempts', 'scenario_attempts', 'placement_attempts', 'users'],
    (tx) => tx`
    select (select count(*) from users where tenant_id = ${bank.id})::int as users,
           ((select count(*) from quiz_attempts where tenant_id = ${bank.id})
            + (select count(*) from scenario_attempts where tenant_id = ${bank.id})
            + (select count(*) from placement_attempts where tenant_id = ${bank.id}))::int as attempts`,
  );
  assert.deepEqual(n, { users: 10_000, attempts: 500_000 });
  const res = await a.call(server, 'GET', r.SUMMARY, admin);
  assert.equal(res.json().trainees, 10_000 - 52);
  assert.equal(res.json().branches.length, bank.branches);
});

test('NFR-04: GET /reports/summary p95 < 300 ms (sequential and 10 concurrent)', async () => {
  const out = await measure(SUMMARIES, 'summary');
  assert.ok(out.sequentialP95 < 300, `sequential p95 ${out.sequentialP95} ms`);
  assert.ok(out.concurrentP95 < 300, `concurrent p95 ${out.concurrentP95} ms`);
});

test('NFR-04: GET /reports/trainees p95 < 300 ms (sequential and 10 concurrent)', async () => {
  const out = await measure(LISTS, 'trainees');
  assert.ok(out.sequentialP95 < 300, `sequential p95 ${out.sequentialP95} ms`);
  assert.ok(out.concurrentP95 < 300, `concurrent p95 ${out.concurrentP95} ms`);
});

// T-22 / FR-17 on the same bank (9,948 trainees, just under the 10,000 cap; the BVA at the cap
// itself is in report-export.test.ts): the full HTTP path — session, scope + rows, file, audit.
const EXPORT = '/api/v1/reports/export';

async function exportTimes(url: string, runs: number): Promise<{ ms: number[]; bytes: number }> {
  const ms: number[] = [];
  let bytes = 0;
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    const res = await a.call(server, 'GET', url, admin);
    ms.push(performance.now() - start);
    assert.equal(res.statusCode, 200, url);
    bytes = res.rawPayload.length;
  }
  return { ms, bytes };
}

test('NFR-04 / FR-17: XLSX export of ~10,000 trainees — p95 < 5 s', async () => {
  await exportTimes(`${EXPORT}?format=xlsx`, 1); // warm-up (pool, plan cache)
  const { ms, bytes } = await exportTimes(`${EXPORT}?format=xlsx&sort=average&dir=desc`, 10);
  console.log(`NFR-04 XLSX 9,948 rows: p95 ${Math.round(p95(ms))} ms, ${bytes} bytes`);
  assert.ok(p95(ms) < 5000, `p95 ${p95(ms)}`);
});

test('NFR-04 / FR-17: PDF export of ~1,100 rows p95 < 5 s; the whole bank (9,948 > 2,000) → 422', async () => {
  // «موظف 1…»: 1,000–1,999 and 100–199 and so on — about 1,100 trainees, ≈ 37 A4 pages. T-25: the
  // full bank (≈ 330 pages, ≈ 7.3 s here) is over the PDF cap of 2,000 rows, chosen so a PDF meets
  // NFR-04; it is refused at once (XLSX keeps 10,000). The cap itself: limits-export.test.ts.
  const q = encodeURIComponent('موظف 1');
  await exportTimes(`${EXPORT}?format=pdf&q=${q}`, 1); // the browser launch is not part of it
  const { ms: small } = await exportTimes(`${EXPORT}?format=pdf&q=${q}`, 5);
  console.log(`NFR-04 PDF ~1,100 rows: p95 ${Math.round(p95(small))} ms`);
  assert.ok(p95(small) < 5000, `p95 ${p95(small)}`);
  const start = performance.now();
  const whole = await a.call(server, 'GET', `${EXPORT}?format=pdf`, admin);
  assert.equal(whole.statusCode, 422);
  assert.equal(whole.json().maxRows, 2000);
  assert.ok(performance.now() - start < 1000, 'refused without rendering');
});
