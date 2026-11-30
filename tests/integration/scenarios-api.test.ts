// T-11 / FR-11 (critical): simulator API — what the browser gets, the per-step check, grading on
// the server and the negative security cases.
// Techniques: equivalence classes of the responses (no grade or feedback in a GET; a check reveals
// only the chosen option); acceptance 4 × excellent = 100%, 4 × wrong = 0%, option of another step
// = 422; every step × option (16 × 3 = 48) checked against the key; decision table of invalid runs
// and checks (each → 422, nothing stored); role matrix × 4 endpoints (401/403); malformed, unknown,
// draft and non-scenario ids → one 404; cross-bank and cross-user isolation (API and RLS).
// (Idempotency, worst case, properties, concurrency, stress and 409 stale: scenarios-limits.)
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import {
  ANSWER_FIELDS,
  scenarioDetailSchema,
  scenarioListSchema,
  scenarioResultSchema,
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

test('FR-11: GET scenario — steps with versions and options (id, text) only', async () => {
  const res = await s.get(server, s.urlScenario(fx.id), await session());
  assert.equal(res.statusCode, 200);
  const d = scenarioDetailSchema.parse(res.json());
  assert.equal(d.title_ar, 'سائح يصرف عملة');
  assert.deepEqual(
    d.steps.map((st) => [st.id, st.version, st.options.length]),
    fx.steps.map((st) => [st.id, st.version, 3]),
  );
  assert.ok(d.steps.every((st) => st.prompt.length > 0));
  for (const field of LEAKS) assert.ok(!res.body.includes(`"${field}"`), field);
  for (const st of fx.steps) {
    for (const fb of st.feedback.values()) assert.ok(!res.body.includes(fb), 'feedback leaked');
  }
});

test('FR-11: check — every step × option (48) returns exactly that option’s grade and feedback', async () => {
  const token = await session();
  let n = 0;
  for (const sc of all) {
    for (const st of sc.steps) {
      for (const grade of [0, 1, 2] as const) {
        const optionId = st.byGrade[grade];
        const res = await s.post(server, token, s.urlCheck(sc.id, st.id), {
          version: st.version,
          optionId,
        });
        assert.equal(res.statusCode, 200);
        const r = stepResultSchema.parse(res.json());
        assert.deepEqual(r, {
          stepId: st.id,
          optionId,
          grade,
          feedback_ar: st.feedback.get(optionId),
        });
        // Only the chosen option: no other option's feedback in the answer.
        for (const [id, fb] of st.feedback) if (id !== optionId) assert.ok(!res.body.includes(fb));
        n++;
      }
    }
  }
  assert.equal(n, 48);
  assert.equal((await s.attemptRows(dbs)).length, 0);
});

test('FR-11: check — decision table of invalid checks (422 / 404 / 409)', async () => {
  const token = await session();
  const st = step0();
  const otherStep = fx.steps[1] as s.StepKey;
  const cases: Array<[string, string, unknown, number]> = [
    [
      'option of another step',
      s.urlCheck(fx.id, st.id),
      { version: 1, optionId: otherStep.byGrade[2] },
      422,
    ],
    ['unknown option', s.urlCheck(fx.id, st.id), { version: 1, optionId: randomUUID() }, 422],
    ['option not a uuid', s.urlCheck(fx.id, st.id), { version: 1, optionId: "' or 1=1" }, 422],
    ['version missing', s.urlCheck(fx.id, st.id), { optionId: st.byGrade[2] }, 422],
    [
      'extra field',
      s.urlCheck(fx.id, st.id),
      { version: 1, optionId: st.byGrade[2], grade: 2 },
      422,
    ],
    [
      'stale version',
      s.urlCheck(fx.id, st.id),
      { version: st.version + 1, optionId: st.byGrade[2] },
      409,
    ],
    [
      'step of another scenario',
      s.urlCheck(fx.id, other.steps[0]?.id as string),
      { version: 1, optionId: st.byGrade[2] },
      404,
    ],
    ['unknown step', s.urlCheck(fx.id, randomUUID()), { version: 1, optionId: st.byGrade[2] }, 404],
    ['malformed step', s.urlCheck(fx.id, 'x'), { version: 1, optionId: st.byGrade[2] }, 404],
    ['scenario id as step', s.urlCheck(fx.id, fx.id), { version: 1, optionId: st.byGrade[2] }, 404],
  ];
  for (const [name, url, payload, status] of cases) {
    const res = await s.post(server, token, url, payload);
    assert.equal(res.statusCode, status, name);
    assert.match(String(res.headers['content-type']), /problem\+json/, name);
  }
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
    const res = await s.submit(server, token, fx.id, s.body(s.run(fx, grades)));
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

test('FR-11: attempt stored with scenario version, step versions, options and grades', async () => {
  const res = await s.submit(server, await session(), fx.id, s.body(s.run(fx, [2, 1, 0, 2])));
  const [row] = await s.attemptRows(dbs);
  assert.equal(row?.id, res.json().id);
  assert.deepEqual(
    [row?.tenant_id, row?.user_id, row?.scenario_id, row?.scenario_version],
    [h.BANK_A, ids.trainee, fx.id, 1],
  );
  assert.deepEqual([row?.points, row?.max_points, row?.score], [5, 8, 63]);
  assert.deepEqual(
    row?.picks,
    s.run(fx, [2, 1, 0, 2]).map((pk, i) => ({ ...pk, grade: [2, 1, 0, 2][i] })),
  );
  const [a] = await s.auditRows(dbs);
  assert.equal(a?.actor_id, ids.trainee);
  assert.equal(a?.target, `scenario_attempt:${row?.id}`);
});

test('FR-11: decision table of invalid runs — each 422, nothing stored', async () => {
  const token = await session();
  const good = s.run(fx, [2]);
  const withFirst = (patch: Record<string, unknown>) => [
    { ...good[0], ...patch },
    ...good.slice(1),
  ];
  const cases: Array<[string, unknown]> = [
    ['option of another step', s.body(withFirst({ optionId: fx.steps[1]?.byGrade[2] }))],
    ['option of another scenario', s.body(withFirst({ optionId: other.steps[0]?.byGrade[2] }))],
    ['unknown option', s.body(withFirst({ optionId: randomUUID() }))],
    ['step of another scenario', s.body(withFirst({ stepId: other.steps[0]?.id }))],
    ['unknown step', s.body(withFirst({ stepId: randomUUID() }))],
    ['duplicate step', s.body([good[0], good[0], good[2], good[3]])],
    ['missing step (3 of 4)', s.body(good.slice(1))],
    ['extra pick', s.body([...good, { ...good[0], stepId: randomUUID() }])],
    ['version 0', s.body(withFirst({ version: 0 }))],
    ['version "1"', s.body(withFirst({ version: '1' }))],
    ['grade sent by the client', s.body(withFirst({ grade: 2 }))],
    ['no picks', s.body([])],
    ['21 picks', s.body(Array.from({ length: 21 }, () => good[0]))],
    ['idemKey not a uuid', s.body(good, 'key-1')],
    ['idemKey missing', { picks: good }],
    ['injected option id', s.body(withFirst({ optionId: "' or 1=1 --" }))],
    ['injected key', s.body(good, "'; drop table scenario_attempts; --")],
    ['extra top-level field', { ...s.body(good), percent: 100 }],
    ['not an object', [1, 2]],
  ];
  for (const [name, payload] of cases) {
    const res = await s.submit(server, token, fx.id, payload);
    assert.equal(res.statusCode, 422, name);
    assert.match(String(res.headers['content-type']), /problem\+json/, name);
  }
  // Malformed JSON, prototype poisoning and an oversized body stop at the parser (400).
  assert.equal((await s.submit(server, token, fx.id, '{"idemKey":')).statusCode, 400);
  const poisoned = `{"idemKey":"${randomUUID()}","picks":[],"__proto__":{"x":1}}`;
  assert.equal((await s.submit(server, token, fx.id, poisoned)).statusCode, 400);
  const huge = s.body(good.map((pk) => ({ ...pk, pad: 'x'.repeat(3000) })));
  assert.equal((await s.submit(server, token, fx.id, huge)).statusCode, 400);
  assert.equal((await s.attemptRows(dbs)).length, 0);
  assert.equal((await s.auditRows(dbs)).length, 0);
});

test('FR-11: malformed, unknown, step, unit and draft ids → the same 404 on GET, check and POST', async () => {
  const token = await session();
  const draftId = randomUUID();
  const draft = { slug: 'draft', title_en: 'Draft', title_ar: 'مسودة', level: 'B1' };
  await dbs.owner`insert into content_items (id, kind, position) values (${draftId}, 'scenario', 99)`;
  await dbs.owner`insert into content_versions (item_id, version, status, body)
                  values (${draftId}, 1, 'draft', ${dbs.owner.json(draft)})`;
  try {
    const [unit] = await dbs.owner`select id from content_published where kind = 'unit' limit 1`;
    const bad = ['not-a-uuid', "1' or '1'='1", randomUUID(), step0().id, String(unit?.id), draftId];
    const bodies = new Set<string>();
    const st = step0();
    for (const raw of bad) {
      const id = encodeURIComponent(raw);
      const g = await s.get(server, s.urlScenario(id), token);
      const c = await s.post(server, token, s.urlCheck(id, st.id), {
        version: 1,
        optionId: st.byGrade[2],
      });
      const sub = await s.submit(server, token, id, s.body(s.run(fx, [2])));
      for (const r of [g, c, sub]) {
        assert.equal(r.statusCode, 404, raw);
        bodies.add(r.body);
      }
    }
    assert.equal(bodies.size, 1);
    const list = scenarioListSchema.parse((await s.get(server, s.URL_LIST, token)).json());
    assert.ok(!list.scenarios.some((x) => x.id === draftId));
  } finally {
    await dbs.owner`delete from content_versions where item_id = ${draftId}`;
    await dbs.owner`delete from content_items where id = ${draftId}`;
  }
  assert.equal((await s.attemptRows(dbs)).length, 0);
});

test('FR-11: role matrix × 4 endpoints — no session 401, manager/bank admin/platform admin 403', async () => {
  const cases: Array<[h.UserKey | 'none', number, number]> = [
    ['none', 401, 401],
    ['manager', 403, 403],
    ['admin', 403, 403],
    ['platform', 403, 403],
    ['trainee', 200, 201],
  ];
  const st = step0();
  for (const [who, getStatus, postStatus] of cases) {
    const token = who === 'none' ? undefined : await session(who);
    assert.equal((await s.get(server, s.URL_LIST, token)).statusCode, getStatus, `${who} list`);
    assert.equal((await s.get(server, s.urlScenario(fx.id), token)).statusCode, getStatus, who);
    const c = await s.post(server, token, s.urlCheck(fx.id, st.id), {
      version: st.version,
      optionId: st.byGrade[1],
    });
    assert.equal(c.statusCode, getStatus, `${who} check`);
    const res = await s.submit(server, token, fx.id, s.body(s.run(fx, [2])));
    assert.equal(res.statusCode, postStatus, `${who} POST`);
  }
  assert.equal((await s.attemptRows(dbs)).length, 1);
});

test('FR-11/FR-03: another bank or another trainee never sees attempts (API and RLS)', async () => {
  const key = randomUUID();
  const a = await s.submit(server, await session(), fx.id, s.body(s.run(fx, [2]), key));
  assert.equal(a.statusCode, 201);
  const tokenB = await session('traineeB');
  const b = await s.submit(server, tokenB, fx.id, s.body(s.run(fx, [0]), key));
  assert.equal(b.statusCode, 201);
  assert.notEqual(b.json().id, a.json().id);
  assert.equal(b.json().percent, 0);
  const [peer] = await p.addTrainees(dbs, h.BANK_A, 1);
  const tokenPeer = await h.insertSession(dbs, { id: String(peer), bank: h.BANK_A }, clock.now);
  for (const [token, attempts] of [
    [tokenB, 1],
    [tokenPeer, 0],
  ] as const) {
    const list = scenarioListSchema.parse((await s.get(server, s.URL_LIST, token)).json());
    const d = scenarioDetailSchema.parse((await s.get(server, s.urlScenario(fx.id), token)).json());
    assert.equal(list.scenarios[0]?.attempts, attempts);
    assert.ok(list.scenarios.every((x) => x.best === null || x.best === 0));
    assert.equal(d.attempts, attempts);
  }
  const seen = await withTenant(
    dbs.db,
    h.BANK_B,
    (tx) =>
      tx`select id from scenario_attempts where id = ${a.json().id} or user_id = ${ids.trainee}`,
  );
  assert.equal(seen.length, 0);
  await assert.rejects(
    withTenant(
      dbs.db,
      h.BANK_B,
      (tx) => tx`insert into scenario_attempts (tenant_id, user_id, scenario_id, scenario_version,
                   picks, points, max_points, score, idem_key)
                 values (${h.BANK_A}, ${ids.trainee}, ${fx.id}, 1, '[{}]', 8, 8, 100, ${randomUUID()})`,
    ),
    /row-level security/,
  );
  // The app role can neither change nor remove a stored attempt.
  await assert.rejects(
    withTenant(dbs.db, h.BANK_A, (tx) => tx`update scenario_attempts set score = 100`),
    /permission denied/,
  );
  await assert.rejects(
    withTenant(dbs.db, h.BANK_A, (tx) => tx`delete from scenario_attempts`),
    /permission denied/,
  );
});
