// T-11 / FR-11 (critical): simulator API — what the browser gets, runs and frozen per-step checks,
// grading on the server and the negative security cases.
// Techniques: equivalence classes of the responses (no grade or feedback in a GET or a new run;
// a check reveals only the option frozen); acceptance 4 × excellent = 100%, 4 × wrong = 0%,
// option of another step = 422; every step × option (16 × 3 = 48) checked against the key, each
// in its own run; decision table of checks (first pick, same again, another option = 409,
// option of another step / unknown = 422, closed run = 409, unknown/foreign run or step = 404);
// decision table of invalid submissions (422 / 404 / 409, nothing stored); role matrix × 5
// endpoints (401/403); malformed, unknown, step, unit, draft and step-less ids → one 404;
// cross-bank and cross-user isolation of runs and attempts (API and RLS).
// (Idempotency, worst case, properties, concurrency, stress, versions: scenarios-limits.)
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import {
  ANSWER_FIELDS,
  SCENARIO_PICK_FROZEN,
  SCENARIO_RUN_CLOSED,
  scenarioDetailSchema,
  scenarioListSchema,
  scenarioResultSchema,
  scenarioRunSchema,
  stepResultSchema,
} from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as h from './helpers.ts';
import * as p from './placement-helpers.ts';
import * as s from './scenarios-helpers.ts';

const dbs = h.openDbs();
const clock: p.Clock = { now: Date.parse('2026-12-01T08:00:00.000Z') };
let ids: Record<h.UserKey, string>;
let server: FastifyInstance;
let all: s.ScenarioKey[];
let fx: s.ScenarioKey;
let other: s.ScenarioKey;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  all = await s.scenarioKeys(dbs);
  fx = all[0] as s.ScenarioKey;
  other = all[2] as s.ScenarioKey;
  server = await p.buildServer(dbs, clock);
});
beforeEach(async () => {
  await h.reset(dbs);
  ids = await h.seed(dbs);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const session = (k: h.UserKey = 'trainee') =>
  h.insertSession(dbs, { id: ids[k], bank: h.USERS[k].bank }, clock.now);
const LEAKS = [...ANSWER_FIELDS, 'feedback', 'points', 'percent'];
const step0 = () => fx.steps[0] as s.StepKey;

function noLeaks(body: string) {
  for (const field of LEAKS) assert.ok(!body.includes(`"${field}"`), field);
  for (const st of fx.steps) {
    for (const fb of st.feedback.values()) assert.ok(!body.includes(fb), 'feedback leaked');
  }
}

test('FR-11: GET list — 4 scenarios by level (B1 then B2), 4 steps each, no progress, no grades', async () => {
  const res = await s.get(server, s.URL_LIST, await session());
  assert.equal(res.statusCode, 200);
  const list = scenarioListSchema.parse(res.json());
  assert.deepEqual(
    list.scenarios.map((x) => [x.slug, x.level, x.stepCount]),
    [
      ['fx', 'B1', 4],
      ['acct', 'B1', 4],
      ['cmp', 'B2', 4],
      ['fraud', 'B2', 4],
    ],
  );
  for (const x of list.scenarios) assert.deepEqual([x.attempts, x.best, x.last], [0, null, null]);
  for (const field of ANSWER_FIELDS) assert.ok(!res.body.includes(`"${field}"`), field);
});

test('FR-11: GET scenario and POST run — steps with versions and options (id, text) only', async () => {
  const token = await session();
  const res = await s.get(server, s.urlScenario(fx.id), token);
  assert.equal(res.statusCode, 200);
  const d = scenarioDetailSchema.parse(res.json());
  assert.equal(d.title_ar, 'سائح يصرف عملة');
  assert.deepEqual(
    d.steps.map((st) => [st.id, st.version, st.options.length]),
    fx.steps.map((st) => [st.id, st.version, 3]),
  );
  noLeaks(res.body);
  const started = await s.post(server, token, s.urlRuns(fx.id), {});
  assert.equal(started.statusCode, 201);
  const r = scenarioRunSchema.parse(started.json());
  assert.deepEqual(r.steps, d.steps);
  noLeaks(started.body);
  const [row] = await s.runRows(dbs);
  assert.deepEqual(
    [row?.id, row?.tenant_id, row?.user_id, row?.status],
    [r.runId, h.BANK_A, ids.trainee, 'open'],
  );
  assert.deepEqual(
    row?.steps,
    fx.steps.map((st) => ({ stepId: st.id, version: st.version })),
  );
});

test('FR-11: check — every step × option (48) returns exactly that option’s grade and feedback', async () => {
  const token = await session();
  let n = 0;
  for (const sc of all) {
    for (const [i, st] of sc.steps.entries()) {
      for (const grade of [0, 1, 2] as const) {
        // A fresh run per option: a step's pick is frozen once checked.
        const runId = await s.startRun(server, token, sc);
        const res = await s.checkGrade(server, token, sc, runId, i, grade);
        assert.equal(res.statusCode, 200);
        const optionId = st.byGrade[grade];
        const r = stepResultSchema.parse(res.json());
        assert.deepEqual(r, {
          stepId: st.id,
          optionId,
          grade,
          feedback_ar: st.feedback.get(optionId),
        });
        for (const [id, fb] of st.feedback) if (id !== optionId) assert.ok(!res.body.includes(fb));
        n++;
      }
    }
  }
  assert.equal(n, 48);
  assert.equal((await s.attemptRows(dbs)).length, 0);
  assert.equal((await s.pickRows(dbs)).length, 48);
  // Starting a run abandons the previous open one: one open run per scenario.
  const runs = await s.runRows(dbs);
  assert.equal(runs.filter((r) => r.status === 'open').length, 4);
});

test('FR-11: check — probing a second option of a checked step is refused; the first pick stays', async () => {
  const token = await session();
  const runId = await s.startRun(server, token, fx);
  const first = await s.checkGrade(server, token, fx, runId, 0, 0);
  assert.equal(first.statusCode, 200);
  for (const grade of [2, 1] as const) {
    const probe = await s.checkGrade(server, token, fx, runId, 0, grade);
    assert.equal(probe.statusCode, 409);
    assert.equal(probe.json().type, SCENARIO_PICK_FROZEN);
    assert.ok(!probe.body.includes(step0().feedback.get(step0().byGrade[grade]) as string));
  }
  // The same option again returns the frozen result (a retry after a lost answer).
  const again = await s.checkGrade(server, token, fx, runId, 0, 0);
  assert.equal(again.statusCode, 200);
  assert.deepEqual(again.json(), first.json());
  const picks = await s.pickRows(dbs);
  assert.deepEqual(
    picks.map((x) => [x.run_id, x.step_id, x.option_id, x.grade]),
    [[runId, step0().id, step0().byGrade[0], 0]],
  );
  assert.equal(picks[0]?.tenant_id, h.BANK_A);
});

test('FR-11: check — decision table of invalid checks (422 / 404 / 409)', async () => {
  const token = await session();
  const runId = await s.startRun(server, token, fx);
  const st = step0();
  const otherRun = await s.startRun(server, token, other);
  const cases: Array<[string, string, unknown, number]> = [
    [
      'option of another step',
      s.urlCheck(fx.id, runId, st.id),
      { optionId: fx.steps[1]?.byGrade[2] },
      422,
    ],
    ['unknown option', s.urlCheck(fx.id, runId, st.id), { optionId: randomUUID() }, 422],
    ['option not a uuid', s.urlCheck(fx.id, runId, st.id), { optionId: "' or 1=1" }, 422],
    [
      'client sends a grade',
      s.urlCheck(fx.id, runId, st.id),
      { optionId: st.byGrade[2], grade: 2 },
      422,
    ],
    ['body missing', s.urlCheck(fx.id, runId, st.id), {}, 422],
    [
      'no run (unknown id)',
      s.urlCheck(fx.id, randomUUID(), st.id),
      { optionId: st.byGrade[2] },
      404,
    ],
    ['malformed run id', s.urlCheck(fx.id, 'x', st.id), { optionId: st.byGrade[2] }, 404],
    [
      'run of another scenario',
      s.urlCheck(fx.id, otherRun, st.id),
      { optionId: st.byGrade[2] },
      404,
    ],
    [
      'step of another scenario',
      s.urlCheck(fx.id, runId, other.steps[0]?.id as string),
      { optionId: st.byGrade[2] },
      404,
    ],
    ['unknown step', s.urlCheck(fx.id, runId, randomUUID()), { optionId: st.byGrade[2] }, 404],
    ['malformed step', s.urlCheck(fx.id, runId, 'x'), { optionId: st.byGrade[2] }, 404],
  ];
  for (const [name, url, payload, status] of cases) {
    const res = await s.post(server, token, url, payload);
    assert.equal(res.statusCode, status, name);
    assert.match(String(res.headers['content-type']), /problem\+json/, name);
  }
  assert.equal((await s.pickRows(dbs)).length, 0);
  // A run replaced by a newer one (abandoned) or already submitted is closed: 409.
  await s.startRun(server, token, fx);
  const closed = await s.post(server, token, s.urlCheck(fx.id, runId, st.id), {
    optionId: st.byGrade[2],
  });
  assert.equal(closed.statusCode, 409);
  assert.equal(closed.json().type, SCENARIO_RUN_CLOSED);
  const done = await s.play(server, token, fx, [2]);
  assert.equal((await s.submit(server, token, fx.id, s.body(done))).statusCode, 201);
  const after = await s.checkGrade(server, token, fx, done, 0, 2);
  assert.equal(after.statusCode, 409);
  assert.equal(after.json().type, SCENARIO_RUN_CLOSED);
});

test('FR-11: acceptance — 4 × excellent = 100%, 4 × wrong = 0%, mixed 2+1+0+2 = 63%; feedback per step', async () => {
  const token = await session();
  const table: Array<[Array<0 | 1 | 2>, number, number]> = [
    [[2, 2, 2, 2], 8, 100],
    [[0, 0, 0, 0], 0, 0],
    [[2, 1, 0, 2], 5, 63],
  ];
  for (const [grades, points, percent] of table) {
    clock.now += 10;
    const res = await s.playAndSubmit(server, token, fx, grades);
    assert.equal(res.statusCode, 201);
    const r = scenarioResultSchema.parse(res.json());
    assert.deepEqual([r.points, r.maxPoints, r.percent, r.scenarioId], [points, 8, percent, fx.id]);
    assert.deepEqual(
      r.steps.map((x) => [x.stepId, x.grade, x.feedback_ar]),
      fx.steps.map((st, i) => [st.id, grades[i], st.feedback.get(st.byGrade[grades[i] as 0])]),
    );
  }
  const row = scenarioListSchema.parse((await s.get(server, s.URL_LIST, token)).json())
    .scenarios[0];
  // A-08: the latest attempt is the official one; best and count kept too.
  assert.deepEqual([row?.attempts, row?.best, row?.last?.percent], [3, 100, 63]);
  const audits = await s.auditRows(dbs);
  assert.deepEqual(
    audits.map((a) => [a.meta.percent, a.meta.points, a.meta.scenarioId]),
    table.map(([, pts, pc]) => [pc, pts, fx.id]),
  );
});

test('FR-11: attempt stored with its run, scenario version, step versions, options and grades', async () => {
  const token = await session();
  const runId = await s.play(server, token, fx, [2, 1, 0, 2]);
  const res = await s.submit(server, token, fx.id, s.body(runId));
  const [row] = await s.attemptRows(dbs);
  assert.equal(row?.id, res.json().id);
  assert.deepEqual(
    [row?.tenant_id, row?.user_id, row?.scenario_id, row?.scenario_version, row?.run_id],
    [h.BANK_A, ids.trainee, fx.id, 1, runId],
  );
  assert.deepEqual([row?.points, row?.max_points, row?.score], [5, 8, 63]);
  assert.deepEqual(
    row?.picks,
    s.run(fx, [2, 1, 0, 2]).map((pk, i) => ({ ...pk, grade: [2, 1, 0, 2][i] })),
  );
  assert.equal((await s.runRows(dbs))[0]?.status, 'submitted');
  const [a] = await s.auditRows(dbs);
  assert.equal(a?.actor_id, ids.trainee);
  assert.equal(a?.target, `scenario_attempt:${row?.id}`);
});

test('FR-11: decision table of invalid submissions — 422 / 404 / 409, nothing stored', async () => {
  const token = await session();
  // Submit before every step is checked → 422 (0 and 3 of 4 checked).
  const fresh = await s.startRun(server, token, fx);
  assert.equal((await s.submit(server, token, fx.id, s.body(fresh))).statusCode, 422);
  for (const i of [0, 1, 2]) await s.checkGrade(server, token, fx, fresh, i, 2);
  assert.equal((await s.submit(server, token, fx.id, s.body(fresh))).statusCode, 422);
  const ready = await s.play(server, token, fx, [2]);
  const cases: Array<[string, unknown, number]> = [
    ['client picks instead of a run', { idemKey: randomUUID(), picks: s.run(fx, [2]) }, 422],
    ['client picks with the run', { ...s.body(ready), picks: s.run(fx, [2]) }, 422],
    ['runId not a uuid', s.body('run-1'), 422],
    ['runId missing', { idemKey: randomUUID() }, 422],
    ['idemKey not a uuid', s.body(ready, 'key-1'), 422],
    ['injected key', s.body(ready, "'; drop table scenario_attempts; --"), 422],
    ['extra top-level field', { ...s.body(ready), percent: 100 }, 422],
    ['not an object', [1, 2], 422],
    ['unknown run', s.body(randomUUID()), 404],
    ['abandoned run', s.body(fresh), 409],
  ];
  for (const [name, payload, status] of cases) {
    const res = await s.submit(server, token, fx.id, payload);
    assert.equal(res.statusCode, status, name);
    assert.match(String(res.headers['content-type']), /problem\+json/, name);
  }
  // A run of another scenario is not found under this one.
  const otherRun = await s.play(server, token, other, [2]);
  assert.equal((await s.submit(server, token, fx.id, s.body(otherRun))).statusCode, 404);
  assert.equal((await s.submit(server, token, fx.id, '{"idemKey":')).statusCode, 400);
  const huge = { ...s.body(ready), pad: 'x'.repeat(3000) };
  assert.equal((await s.submit(server, token, fx.id, huge)).statusCode, 400);
  assert.equal((await s.attemptRows(dbs)).length, 0);
  assert.equal((await s.auditRows(dbs)).length, 0);
  // The run is still open and gradable.
  assert.equal((await s.submit(server, token, fx.id, s.body(ready))).statusCode, 201);
  assert.equal((await s.submit(server, token, fx.id, s.body(ready))).statusCode, 409);
});

test('FR-11: malformed, unknown, step, unit, draft and step-less ids → the same 404 everywhere', async () => {
  const token = await session();
  const draftId = randomUUID();
  const emptyId = randomUUID();
  const body = (slug: string) => ({ slug, title_en: 'X', title_ar: 'س', level: 'B1' });
  await dbs.owner`insert into content_items (id, kind, position)
                  values (${draftId}, 'scenario', 98), (${emptyId}, 'scenario', 99)`;
  await dbs.owner`insert into content_versions (item_id, version, status, body)
                  values (${draftId}, 1, 'draft', ${dbs.owner.json(body('draft'))}),
                         (${emptyId}, 1, 'published', ${dbs.owner.json(body('empty'))})`;
  try {
    const runId = await s.startRun(server, token, fx);
    const [unit] = await dbs.owner`select id from content_published where kind = 'unit' limit 1`;
    const bad = ['not-a-uuid', "1' or '1'='1", randomUUID(), step0().id, String(unit?.id), draftId];
    const bodies = new Set<string>();
    const st = step0();
    for (const raw of bad) {
      const id = encodeURIComponent(raw);
      const res = [
        await s.get(server, s.urlScenario(id), token),
        await s.post(server, token, s.urlRuns(id), {}),
        await s.post(server, token, s.urlCheck(id, runId, st.id), { optionId: st.byGrade[2] }),
        await s.submit(server, token, id, s.body(runId)),
      ];
      for (const r of res) {
        assert.equal(r.statusCode, 404, raw);
        bodies.add(r.body);
      }
    }
    // A published scenario without steps cannot be played.
    const empty = await s.post(server, token, s.urlRuns(emptyId), {});
    assert.equal(empty.statusCode, 404);
    bodies.add(empty.body);
    assert.equal(bodies.size, 1);
    const list = scenarioListSchema.parse((await s.get(server, s.URL_LIST, token)).json());
    assert.ok(!list.scenarios.some((x) => x.id === draftId));
  } finally {
    await dbs.owner.begin(async (tx) => {
      await tx`alter table content_versions disable trigger content_versions_guard`;
      await tx`delete from content_versions where item_id in (${draftId}, ${emptyId})`;
      await tx`alter table content_versions enable trigger content_versions_guard`;
      await tx`delete from content_items where id in (${draftId}, ${emptyId})`;
    });
  }
  assert.equal((await s.attemptRows(dbs)).length, 0);
});

test('FR-11: role matrix × 5 endpoints — no session 401, manager/bank admin/platform admin 403', async () => {
  const runId = await s.startRun(server, await session(), fx);
  const st = step0();
  const cases: Array<[h.UserKey | 'none', number]> = [
    ['none', 401],
    ['manager', 403],
    ['admin', 403],
    ['platform', 403],
  ];
  for (const [who, status] of cases) {
    const token = who === 'none' ? undefined : await session(who);
    const res = [
      await s.get(server, s.URL_LIST, token),
      await s.get(server, s.urlScenario(fx.id), token),
      await s.post(server, token, s.urlRuns(fx.id), {}),
      await s.post(server, token, s.urlCheck(fx.id, runId, st.id), { optionId: st.byGrade[1] }),
      await s.submit(server, token, fx.id, s.body(runId)),
    ];
    assert.deepEqual(
      res.map((r) => r.statusCode),
      [status, status, status, status, status],
      who,
    );
  }
  assert.equal((await s.runRows(dbs)).length, 1);
  assert.equal((await s.pickRows(dbs)).length, 0);
});

test('FR-11/FR-03: another user’s or bank’s run is 404; attempts stay private (API and RLS)', async () => {
  const tokenA = await session();
  const runA = await s.play(server, tokenA, { ...fx, steps: fx.steps.slice(0, 3) }, [2]);
  const st3 = fx.steps[3] as s.StepKey;
  const tokenB = await session('traineeB');
  const [peer] = await p.addTrainees(dbs, h.BANK_A, 1);
  const tokenPeer = await h.insertSession(dbs, { id: String(peer), bank: h.BANK_A }, clock.now);
  for (const token of [tokenB, tokenPeer]) {
    const c = await s.post(server, token, s.urlCheck(fx.id, runA, st3.id), {
      optionId: st3.byGrade[2],
    });
    assert.equal(c.statusCode, 404);
    assert.equal((await s.submit(server, token, fx.id, s.body(runA))).statusCode, 404);
  }
  assert.equal((await s.pickRows(dbs)).length, 3);
  await s.checkGrade(server, tokenA, fx, runA, 3, 2);
  const key = randomUUID();
  const a = await s.submit(server, tokenA, fx.id, s.body(runA, key));
  assert.equal(a.statusCode, 201);
  // Bank B's trainee with the same idemKey gets an attempt of its own.
  const b = await s.playAndSubmit(server, tokenB, fx, [0], key);
  assert.equal(b.statusCode, 201);
  assert.notEqual(b.json().id, a.json().id);
  for (const [token, attempts] of [
    [tokenB, 1],
    [tokenPeer, 0],
  ] as const) {
    const list = scenarioListSchema.parse((await s.get(server, s.URL_LIST, token)).json());
    assert.equal(list.scenarios[0]?.attempts, attempts);
    assert.ok(list.scenarios.every((x) => x.best === null || x.best === 0));
  }
  await withTenant(dbs.db, h.BANK_B, async (tx) => {
    const seen = [
      ...(await tx`select id from scenario_attempts where user_id = ${ids.trainee}`),
      ...(await tx`select id from scenario_runs where id = ${runA}`),
      ...(await tx`select run_id from scenario_run_picks where run_id = ${runA}`),
    ];
    assert.equal(seen.length, 0);
  });
  await assert.rejects(
    withTenant(
      dbs.db,
      h.BANK_B,
      (tx) => tx`insert into scenario_run_picks (tenant_id, run_id, step_id, step_version,
                   option_id, grade)
                 values (${h.BANK_A}, ${runA}, ${st3.id}, 1, ${st3.byGrade[2]}, 2)`,
    ),
    /row-level security/,
  );
  // The app role can neither change nor remove an attempt or a frozen pick, nor reopen a run.
  for (const stmt of [
    'update scenario_attempts set score = 100',
    'delete from scenario_attempts',
    'update scenario_run_picks set grade = 2',
    'delete from scenario_run_picks',
    'update scenario_runs set user_id = user_id',
  ]) {
    await assert.rejects(
      withTenant(dbs.db, h.BANK_A, (tx) => tx.unsafe(stmt)),
      /permission denied/,
      stmt,
    );
  }
  await assert.rejects(
    withTenant(dbs.db, h.BANK_A, (tx) => tx`update scenario_runs set status = 'open'`),
    /closed scenario run cannot change/,
  );
});
