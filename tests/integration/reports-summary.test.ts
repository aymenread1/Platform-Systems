// T-17 / FR-15 (critical): the manager dashboard and the bank summary. A manager of two branches
// sees exactly those two; an empty scope is an empty state (0, null, never NaN); the alert
// thresholds at 49.99/50/50.01 and 69.99/70; the official result of each test is its latest
// attempt (A-08); «before» = first placement (A-02), «after» = latest submitted final (A-09);
// the period's Riyadh-day edges; 401/403 per role; another bank's or branch's id → 404.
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

const NONE = { A2: 0, B1: 0, B2: 0, C1: 0, none: 0 };
const summary = (token: string, params = {}) => r.get(server, `${r.SUMMARY}${r.qs(params)}`, token);

test('FR-15: a manager of two branches sees both and nothing else (other branch, other bank)', async () => {
  const w = await r.world(dbs, 3);
  const [b1, b2, b3] = w.branches as [string, string, string];
  const t1 = await r.trainee(dbs, w, b1);
  const t2 = await r.trainee(dbs, w, b2);
  const t3 = await r.trainee(dbs, w, b3);
  for (const u of c.units.slice(0, 2)) await r.complete(dbs, w.bank, t1, u);
  await r.sim(dbs, w.bank, t2, c.scenarios[0] as string, 60);
  await r.placement(dbs, w.bank, t1, 'B1');
  for (const u of c.units) await r.complete(dbs, w.bank, t3, u);
  await r.placement(dbs, w.bank, t3, 'C1');
  const other = await r.world(dbs, 1);
  await r.complete(
    dbs,
    other.bank,
    await r.trainee(dbs, other, other.branches[0] as string),
    c.units[0] as string,
  );

  const m = await r.manager(dbs, w, [b1, b2]);
  const res = await summary(m.token);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.branches.map((b: { id: string }) => b.id).sort(), [b1, b2].sort());
  assert.equal(res.body.trainees, 2);
  assert.equal(res.body.completion, 10, '(20% + 0%) / 2');
  assert.equal(res.body.average, 80, '(100 + 60) / 2');
  assert.deepEqual(res.body.levels.before, { ...NONE, B1: 1, none: 1 });
  assert.deepEqual(res.body.levels.after, { ...NONE, none: 2 });
  assert.equal(res.body.laggards.total, 2);
  // The bank admin sees all three branches; one branch narrows it.
  const all = await summary(w.adminToken);
  assert.equal(all.body.trainees, 3);
  assert.equal(all.body.branches.length, 3);
  assert.equal((await summary(w.adminToken, { branch: b3 })).body.completion, 100);
  assert.equal((await summary(m.token, { branch: b2 })).body.trainees, 1);
});

test('FR-15: empty scope — no branches, an empty branch, a bank without trainees: 0 and null, no NaN', async () => {
  const w = await r.world(dbs, 2);
  const empty = {
    trainees: 0,
    completion: null,
    average: null,
    levels: { before: NONE, after: NONE },
    laggards: { total: 0, items: [] },
  };
  const none = await r.manager(dbs, w, []);
  const one = await r.manager(dbs, w, [w.branches[0] as string]);
  await r.trainee(dbs, w, w.branches[1] as string);
  for (const [token, branches] of [
    [none.token, 0],
    [one.token, 1],
  ] as const) {
    const res = await summary(token);
    assert.equal(res.status, 200);
    assert.deepEqual({ ...res.body, branches: undefined }, { ...empty, branches: undefined });
    assert.equal(res.body.branches.length, branches);
  }
  const bank = await summary(w.adminToken, { branch: w.branches[0] });
  assert.deepEqual({ ...bank.body, branches: undefined }, { ...empty, branches: undefined });
  // A trainee with no activity at all: 0% completion, no average (not 0, not NaN).
  const lone = await summary(w.adminToken, { branch: w.branches[1] });
  assert.equal(lone.body.completion, 0);
  assert.equal(lone.body.average, null);
  assert.equal(lone.body.laggards.items[0].lowAverage, false);
});

test('FR-15: BVA — alert rule on unrounded values (SQL functions, as the app role)', async () => {
  const cases: Array<[string, number | null, boolean]> = [
    ['report_low_completion', 0, true],
    ['report_low_completion', 49, true],
    ['report_low_completion', 49.99, true],
    ['report_low_completion', 50, false],
    ['report_low_completion', 50.01, false],
    ['report_low_completion', 100, false],
    ['report_low_completion', null, false],
    ['report_low_average', 0, true],
    ['report_low_average', 69, true],
    ['report_low_average', 69.99, true],
    ['report_low_average', 70, false],
    ['report_low_average', 70.01, false],
    ['report_low_average', 100, false],
    ['report_low_average', null, false],
  ];
  for (const [fn, value, low] of cases) {
    const [row] = await dbs.db`select ${dbs.db(fn)}(${value}::numeric) as low`;
    assert.equal(row?.low, low, `${fn}(${value})`);
  }
});

test('FR-15: BVA through the API — completion 4/5/6 of 10 units, average 69.99/70/70.01', async () => {
  const w = await r.world(dbs, 1);
  const b = w.branches[0] as string;
  const n = c.units.length;
  const flags = async (id: string) => {
    const res = await r.get(server, `${r.TRAINEES}?page_size=100`, w.adminToken);
    const row = res.body.items.find((x: { id: string }) => x.id === id);
    return [row.completion, row.average, row.lowCompletion, row.lowAverage];
  };
  for (const [done, low] of [
    [n / 2 - 1, true],
    [n / 2, false],
    [n / 2 + 1, false],
  ] as const) {
    const t = await r.trainee(dbs, w, b);
    for (const u of c.units.slice(0, done)) await r.complete(dbs, w.bank, t, u);
    assert.deepEqual(await flags(t), [(done * 100) / n, 100, low, false], `${done} units`);
  }
  for (const [score, shown, low] of [
    [69.99, 70, true],
    [70, 70, false],
    [70.01, 70, false],
  ] as const) {
    const t = await r.trainee(dbs, w, b);
    await r.sim(dbs, w.bank, t, c.scenarios[0] as string, score);
    assert.deepEqual(await flags(t), [0, shown, true, low], `average ${score}`);
  }
});

test('FR-15/A-08: latest attempt of each test is official; inactive and non-trainees not counted', async () => {
  const w = await r.world(dbs, 1);
  const b = w.branches[0] as string;
  const t = await r.trainee(dbs, w, b);
  const [u1, u2] = c.units as [string, string];
  await r.quiz(dbs, w.bank, t, u1, 3, 3, new Date('2026-06-01T00:00:00Z'));
  await r.quiz(dbs, w.bank, t, u1, 1, 3, new Date('2026-06-02T00:00:00Z'));
  await r.quiz(dbs, w.bank, t, u2, 2, 3, new Date('2026-06-03T00:00:00Z'));
  // An older attempt stored later never replaces the latest one.
  await r.quiz(dbs, w.bank, t, u2, 0, 3, new Date('2026-05-01T00:00:00Z'));
  await r.sim(dbs, w.bank, t, c.scenarios[0] as string, 40, new Date('2026-06-01T00:00:00Z'));
  await r.sim(dbs, w.bank, t, c.scenarios[0] as string, 90, new Date('2026-06-04T00:00:00Z'));
  const off = await r.trainee(dbs, w, b, { active: false });
  await r.sim(dbs, w.bank, off, c.scenarios[0] as string, 10);
  await r.manager(dbs, w, [b]);
  const res = await summary(w.adminToken);
  assert.equal(res.body.trainees, 1);
  // (33.33 + 66.67 + 90) / 3 = 63.33
  assert.equal(res.body.average, 63.3);
  assert.deepEqual(res.body.laggards.items[0].lowAverage, true);
});

test('FR-15/A-02/A-09: before = first placement (any date); after = latest submitted final in period', async () => {
  const w = await r.world(dbs, 1);
  const b = w.branches[0] as string;
  const [t1, t2, t3] = [
    await r.trainee(dbs, w, b),
    await r.trainee(dbs, w, b),
    await r.trainee(dbs, w, b),
  ];
  await r.placement(dbs, w.bank, t1, 'A2', new Date('2025-01-10T00:00:00Z'));
  await r.placement(dbs, w.bank, t1, 'C1', new Date('2026-06-10T00:00:00Z'));
  await r.placement(dbs, w.bank, t2, 'B2');
  await r.final(dbs, w.bank, t1, 'B1', new Date('2026-06-01T00:00:00Z'));
  await r.final(dbs, w.bank, t1, 'B2', new Date('2026-06-20T00:00:00Z'));
  await r.final(dbs, w.bank, t2, null);
  await r.final(dbs, w.bank, t3, 'C1', new Date('2025-12-01T00:00:00Z'));
  const all = await summary(w.adminToken);
  assert.deepEqual(all.body.levels.before, { ...NONE, A2: 1, B2: 1, none: 1 });
  assert.deepEqual(all.body.levels.after, { ...NONE, B2: 1, C1: 1, none: 1 });
  const june = await summary(w.adminToken, { from: '2026-06-01', to: '2026-06-15' });
  assert.deepEqual(june.body.levels.before, all.body.levels.before, 'before ignores the period');
  assert.deepEqual(june.body.levels.after, { ...NONE, B1: 1, none: 2 });
});

test('FR-16: BVA — period edges are Riyadh days: [from 00:00, to + 1 day 00:00)', async () => {
  const w = await r.world(dbs, 1);
  const b = w.branches[0] as string;
  const u = c.units[0] as string;
  // from = 2026-03-01 starts at 2026-02-28T21:00Z; to = 2026-03-31 ends before 2026-03-31T21:00Z.
  const cases: Array<[string, boolean]> = [
    ['2026-02-28T20:59:59.999Z', false],
    ['2026-02-28T21:00:00.000Z', true],
    ['2026-03-31T20:59:59.999Z', true],
    ['2026-03-31T21:00:00.000Z', false],
  ];
  for (const [at, inside] of cases) {
    const t = await r.trainee(dbs, w, b, { name: at });
    await r.complete(dbs, w.bank, t, u, new Date(at));
    const res = await r.get(
      server,
      `${r.TRAINEES}${r.qs({ from: '2026-03-01', to: '2026-03-31', q: at })}`,
      w.adminToken,
    );
    const row = res.body.items[0];
    assert.equal(row.completion, inside ? 100 / c.units.length : 0, at);
    assert.equal(row.average, inside ? 100 : null, at);
  }
});

test('FR-15: 401 without a session; trainee and platform admin 403 (A-04)', async () => {
  const ids = await h.seed(dbs);
  for (const url of [r.SUMMARY, r.TRAINEES]) {
    assert.equal((await r.get(server, url)).status, 401);
    for (const key of ['trainee', 'platform'] as const) {
      assert.equal(
        (await r.get(server, url, await a.seeded(dbs, ids, key))).status,
        403,
        `${key} ${url}`,
      );
    }
    assert.equal((await r.get(server, url, await a.seeded(dbs, ids, 'manager'))).status, 200);
  }
});

test("FR-15: another bank's branch, another manager's branch and an unknown id → 404; malformed → 422", async () => {
  const w = await r.world(dbs, 2);
  const other = await r.world(dbs, 1);
  const m = await r.manager(dbs, w, [w.branches[0] as string]);
  const cases: Array<[string, string, number]> = [
    [m.token, other.branches[0] as string, 404],
    [w.adminToken, other.branches[0] as string, 404],
    [m.token, w.branches[1] as string, 404],
    [m.token, '00000000-0000-4000-8000-000000000000', 404],
    [w.adminToken, '00000000-0000-4000-8000-000000000000', 404],
    [m.token, 'not-a-uuid', 422],
    [m.token, w.branches[0] as string, 200],
  ];
  for (const url of [r.SUMMARY, r.TRAINEES]) {
    for (const [token, branch, status] of cases) {
      const res = await r.get(server, `${url}?branch=${encodeURIComponent(branch)}`, token);
      assert.equal(res.status, status, `${url} ${branch}`);
      if (status === 404)
        assert.deepEqual(res.body, { type: 'about:blank', title: 'Not Found', status: 404 });
    }
  }
});

test('FR-15: laggards — all counted, 20 listed, lowest completion first, with their reasons', async () => {
  const w = await r.world(dbs, 1);
  const b = w.branches[0] as string;
  for (let i = 0; i < 22; i++) {
    const t = await r.trainee(dbs, w, b, { name: `متدرب ${String(i).padStart(2, '0')}` });
    if (i % 2 === 0) await r.complete(dbs, w.bank, t, c.units[0] as string);
  }
  const ok = await r.trainee(dbs, w, b);
  for (const u of c.units) await r.complete(dbs, w.bank, ok, u);
  const res = await summary(w.adminToken);
  assert.equal(res.body.trainees, 23);
  assert.equal(res.body.laggards.total, 22);
  assert.equal(res.body.laggards.items.length, 20);
  const completions = res.body.laggards.items.map((x: { completion: number }) => x.completion);
  assert.deepEqual(
    completions,
    [...completions].sort((x, y) => x - y),
  );
  assert.equal(res.body.laggards.items[0].fullName, 'متدرب 01');
  assert.deepEqual(
    [res.body.laggards.items[0].lowCompletion, res.body.laggards.items[0].lowAverage],
    [true, false],
  );
});
