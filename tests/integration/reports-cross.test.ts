// FIX-04 / gate D-19 (QUALITY ب) FR-15 (critical):
// - the alert rule with completion × average crossed (not each alone): completion just below, at
//   and above 50% × average just below, at and above 70% (3 × 3), plus a trainee with no activity
//   (0%, no average). Each row's flags, the laggard count and the laggard list must match the
//   oracle «low completion (< 50) OR low average (< 70)»;
// - SQL-injection and LIKE payloads in every query parameter of the summary and the trainee table
//   (not only a malformed branch id): free text (q) is data and matches nothing, every other
//   parameter is refused with 422; no 5xx, and the bank's data is unchanged afterwards.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';
import * as r from './reports-helpers.ts';

const dbs = h.openDbs();
let server: FastifyInstance;
let c: r.Content;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  c = await r.content(dbs);
  server = await a.buildServer(dbs);
});
beforeEach(() => h.reset(dbs));
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const T0 = new Date('2026-06-01T09:00:00Z');
const T1 = new Date('2026-06-10T09:00:00Z');

/**
 * A trainee with `done` completed units whose latest quiz is 14/20 (70%) each, and one simulator
 * result chosen so the average of all latest results is exactly `average`; `null` → no activity.
 */
async function traineeWith(w: r.World, done: number, average: number | null): Promise<string> {
  const t = await r.trainee(dbs, w, w.branches[0] as string);
  if (average === null) return t;
  for (const unit of c.units.slice(0, done)) {
    await r.complete(dbs, w.bank, t, unit, T0);
    await r.quiz(dbs, w.bank, t, unit, 14, 20, T1);
  }
  // (70·done + s) / (done + 1) = average  ⇔  s = average·(done + 1) − 70·done
  const s = Math.round((average * (done + 1) - 70 * done) * 100) / 100;
  await r.sim(dbs, w.bank, t, c.scenarios[0] as string, s, T1);
  return t;
}

test('FR-15: completion {below, at, above 50%} × average {69.99, 70, 70.01} crossed, plus no activity', async () => {
  const n = c.units.length;
  assert.equal(n % 2, 0, 'an even number of units puts 50% on a whole unit');
  const w = await r.world(dbs, 1);
  const rows: Array<{ id: string; done: number; average: number | null }> = [];
  for (const done of [n / 2 - 1, n / 2, n / 2 + 1]) {
    for (const average of [69.99, 70, 70.01]) {
      rows.push({ id: await traineeWith(w, done, average), done, average });
    }
  }
  rows.push({ id: await traineeWith(w, 0, null), done: 0, average: null });
  const page = await r.get(server, `${r.TRAINEES}?page_size=100`, w.adminToken);
  assert.equal(page.status, 200);
  const laggards: string[] = [];
  for (const row of rows) {
    const got = page.body.items.find((x: { id: string }) => x.id === row.id);
    const lowC = (row.done * 100) / n < 50;
    const lowA = row.average !== null && row.average < 70;
    if (lowC || lowA) laggards.push(row.id);
    assert.deepEqual(
      [got.completion, got.lowCompletion, got.lowAverage],
      [(row.done * 100) / n, lowC, lowA],
      `${row.done}/${n} units × average ${row.average}`,
    );
    if (row.average === null) assert.equal(got.average, null);
  }
  const summary = await r.get(server, r.SUMMARY, w.adminToken);
  assert.equal(summary.status, 200);
  assert.equal(summary.body.laggards.total, laggards.length);
  assert.deepEqual(
    summary.body.laggards.items.map((x: { id: string }) => x.id).sort(),
    [...laggards].sort(),
  );
  assert.equal(
    laggards.length,
    3 + 2 + 1,
    'the low-completion row, the rest of the 69.99 column, idle',
  );
});

const PAYLOADS = [
  "' OR '1'='1",
  "'; DROP TABLE users; --",
  '1) UNION SELECT email FROM users --',
  "x' AND pg_sleep(3) IS NULL --",
  '%',
  '_',
  '\\',
  '$1',
];

test('FR-15/FR-16: injection — every query parameter with SQL and LIKE payloads; no 5xx, nothing changed', async () => {
  const w = await r.world(dbs, 2);
  for (let i = 0; i < 3; i++) await traineeWith(w, 1, 80);
  const before = await h.countRows(dbs, 'users');
  for (const p of PAYLOADS) {
    const enc = encodeURIComponent(p);
    // Free text: data, never code — it matches no trainee, the page is answered normally.
    const q = await r.get(server, `${r.TRAINEES}?q=${enc}`, w.adminToken);
    assert.equal(q.status, 200, `q=${p}`);
    assert.equal(q.body.total, 0, `q=${p} matched something`);
    // Every other parameter is a closed set or a format: refused before any SQL.
    for (const url of [r.SUMMARY, r.TRAINEES]) {
      for (const param of ['branch', 'from', 'to', `x${enc}`]) {
        const extra =
          param === 'from' ? '&to=2026-06-30' : param === 'to' ? '&from=2026-06-01' : '';
        const res = await r.get(server, `${url}?${param}=${enc}${extra}`, w.adminToken);
        assert.equal(res.status, 422, `${url} ${param}=${p}`);
      }
    }
    for (const param of ['sort', 'dir', 'page', 'page_size']) {
      const res = await r.get(server, `${r.TRAINEES}?${param}=${enc}`, w.adminToken);
      assert.equal(res.status, 422, `${param}=${p}`);
    }
  }
  assert.equal(await h.countRows(dbs, 'users'), before);
  const after = await r.get(server, `${r.TRAINEES}?page_size=100`, w.adminToken);
  assert.equal(after.body.total, 3, 'the bank still has exactly its three trainees');
});
