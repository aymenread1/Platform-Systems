// T-09 / FR-09 (critical): units API — what the browser gets, grading and completion on the
// server, and the negative security cases.
// Techniques: equivalence classes of the responses (no answer data in a GET); BVA on the
// completion threshold of the real 3-question quizzes (0/3, 1/3, 2/3, 3/3); decision table of
// invalid sheets (each → 422, nothing stored); role matrix × 3 endpoints (401/403); malformed,
// unknown and draft unit ids → one 404; cross-bank and cross-user isolation (API and RLS);
// (the stale-version 409 is in units-limits.test.ts).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { ANSWER_FIELDS, quizResultSchema, unitDetailSchema, unitListSchema } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as h from './helpers.ts';
import * as p from './placement-helpers.ts';
import * as u from './units-helpers.ts';

const { USERS } = h;
const dbs = h.openDbs();
const clock: p.Clock = { now: Date.parse('2026-12-01T08:00:00.000Z') };
let ids: Record<h.UserKey, string>;
let server: FastifyInstance;
let units: u.UnitKey[];
let unit: u.UnitKey;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  units = await u.unitKeys(dbs);
  unit = units[0] as u.UnitKey;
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
  h.insertSession(dbs, { id: ids[k], bank: USERS[k].bank }, clock.now);
const LEAKS = [...ANSWER_FIELDS, 'rightIndex', 'corrections', 'answer', 'isCorrect'];

test('FR-09: GET list — 10 published units in order, titles and objectives, no progress yet', async () => {
  const res = await u.get(server, u.URL_LIST, await session());
  assert.equal(res.statusCode, 200);
  const list = unitListSchema.parse(res.json());
  assert.equal(list.units.length, 10);
  assert.deepEqual(
    list.units.map((x) => x.id),
    units.map((x) => x.id),
  );
  assert.equal(list.units[0]?.title_en, 'First Impressions at the Counter');
  for (const x of list.units) {
    assert.ok(x.objectives_ar.length > 0);
    assert.deepEqual(
      [x.completed, x.completedAt, x.attempts, x.best, x.last],
      [false, null, 0, null, null],
    );
  }
  for (const field of LEAKS) assert.ok(!res.body.includes(`"${field}"`), field);
});

test('FR-09: GET unit — phrases and 3 questions with versions, nothing that reveals an answer', async () => {
  const res = await u.get(server, u.urlUnit(unit.id), await session());
  assert.equal(res.statusCode, 200);
  const d = unitDetailSchema.parse(res.json());
  assert.equal(d.phrases.length, 5);
  assert.ok(d.phrases.every((ph) => ph.en.length > 0 && ph.ar.length > 0));
  assert.deepEqual(
    d.questions.map((q) => [q.id, q.version, q.options.length]),
    unit.questions.map((q) => [q.id, q.version, q.options]),
  );
  for (const field of LEAKS) assert.ok(!res.body.includes(`"${field}"`), field);
});

test('FR-09: malformed, unknown, non-unit and draft unit ids → the same 404 on GET and POST', async () => {
  const token = await session();
  const draftId = randomUUID();
  const draft = { title_en: 'Draft', title_ar: 'مسودة', objectives_ar: 'مسودة' };
  await dbs.owner`insert into content_items (id, kind, position) values (${draftId}, 'unit', 99)`;
  await dbs.owner`insert into content_versions (item_id, version, status, body)
                  values (${draftId}, 1, 'draft', ${dbs.owner.json(draft)})`;
  try {
    const bad = [
      'not-a-uuid',
      "1' or '1'='1",
      randomUUID(),
      unit.questions[0]?.id as string,
      draftId,
      '00000000-0000-0000-0000-000000000000',
    ];
    const bodies = new Set<string>();
    for (const id of bad) {
      const g = await u.get(server, u.urlUnit(encodeURIComponent(id)), token);
      const s = await u.submit(server, token, encodeURIComponent(id), u.body(u.sheet(unit, 3)));
      assert.equal(g.statusCode, 404, id);
      assert.equal(s.statusCode, 404, id);
      bodies.add(g.body).add(s.body);
    }
    assert.equal(bodies.size, 1);
    const list = unitListSchema.parse((await u.get(server, u.URL_LIST, token)).json());
    assert.ok(!list.units.some((x) => x.id === draftId));
  } finally {
    await dbs.owner`delete from content_versions where item_id = ${draftId}`;
    await dbs.owner`delete from content_items where id = ${draftId}`;
  }
  assert.equal((await u.attemptRows(dbs)).length, 0);
});

test('FR-09: role matrix × 3 endpoints — no session 401, manager/bank admin/platform admin 403', async () => {
  const cases: Array<[h.UserKey | 'none', number, number]> = [
    ['none', 401, 401],
    ['manager', 403, 403],
    ['admin', 403, 403],
    ['platform', 403, 403],
    ['trainee', 200, 201],
  ];
  for (const [who, getStatus, postStatus] of cases) {
    const token = who === 'none' ? undefined : await session(who);
    assert.equal((await u.get(server, u.URL_LIST, token)).statusCode, getStatus, `${who} list`);
    assert.equal((await u.get(server, u.urlUnit(unit.id), token)).statusCode, getStatus, who);
    const res = await u.submit(server, token, unit.id, u.body(u.sheet(unit, 3)));
    assert.equal(res.statusCode, postStatus, `${who} POST`);
  }
  assert.equal((await u.attemptRows(dbs)).length, 1);
});

test('FR-09: acceptance + BVA on the threshold — 0/3, 1/3 not completed; 2/3, 3/3 completed', async () => {
  const table: Array<[number, boolean]> = [
    [0, false],
    [1, false],
    [2, true],
    [3, true],
  ];
  for (const [right, completed] of table) {
    const [user] = await p.addTrainees(dbs, h.BANK_A, 1);
    const token = await h.insertSession(dbs, { id: String(user), bank: h.BANK_A }, clock.now);
    const res = await u.submit(server, token, unit.id, u.body(u.sheet(unit, right)));
    assert.equal(res.statusCode, 201, String(right));
    const r = quizResultSchema.parse(res.json());
    assert.deepEqual([r.right, r.total, r.passed, r.completed], [right, 3, completed, completed]);
    // The correction: every question with the option chosen and the right one.
    assert.deepEqual(
      r.corrections,
      unit.questions.map((q, i) => ({
        questionId: q.id,
        chosen: i < right ? q.correct : (q.correct + 1) % q.options,
        rightIndex: q.correct,
      })),
    );
    const list = unitListSchema.parse((await u.get(server, u.URL_LIST, token)).json());
    const row = list.units[0];
    assert.equal(row?.completed, completed, String(right));
    assert.equal(row?.completedAt, completed ? r.at : null);
    assert.deepEqual(row?.last, { right, total: 3, at: r.at });
    assert.equal(list.units.filter((x) => x.completed).length, completed ? 1 : 0);
  }
  const completions = await u.completionRows(dbs);
  assert.equal(completions.length, 2);
  const audits = await u.auditRows(dbs);
  assert.deepEqual(
    audits.map((a) => [a.meta.right, a.meta.completedNow, a.meta.unitId]),
    table.map(([right, c]) => [right, c, unit.id]),
  );
});

test('FR-09: attempt stored with unit version, question versions and answers; tenant and user set', async () => {
  const res = await u.submit(server, await session(), unit.id, u.body(u.sheet(unit, 2)));
  const [row] = await u.attemptRows(dbs);
  assert.equal(row?.id, res.json().id);
  assert.equal(row?.tenant_id, h.BANK_A);
  assert.equal(row?.user_id, ids.trainee);
  assert.equal(row?.unit_id, unit.id);
  assert.equal(row?.unit_version, unit.version);
  assert.deepEqual([row?.correct, row?.total], [2, 3]);
  assert.deepEqual(row?.answers, u.sheet(unit, 2));
  const [c] = await u.completionRows(dbs);
  assert.equal(c?.attempt_id, row?.id);
  const [a] = await u.auditRows(dbs);
  assert.equal(a?.actor_id, ids.trainee);
  assert.equal(a?.target, `quiz_attempt:${row?.id}`);
});

test('FR-09: decision table of invalid sheets — each 422, nothing stored', async () => {
  const token = await session();
  const good = u.sheet(unit, 3);
  const q0 = unit.questions[0] as u.QuizKey;
  const other = units[1] as u.UnitKey;
  const withFirst = (patch: Record<string, unknown>) => [
    { ...good[0], ...patch },
    ...good.slice(1),
  ];
  const cases: Array<[string, unknown]> = [
    ['index = option count', u.body(withFirst({ answerIndex: q0.options }))],
    ['index −1', u.body(withFirst({ answerIndex: -1 }))],
    ['index 6', u.body(withFirst({ answerIndex: 6 }))],
    ['index 1.5', u.body(withFirst({ answerIndex: 1.5 }))],
    ['index "1"', u.body(withFirst({ answerIndex: '1' }))],
    ['version 0', u.body(withFirst({ version: 0 }))],
    ['unknown question', u.body(withFirst({ questionId: randomUUID() }))],
    ['question of another unit', u.body(withFirst({ questionId: other.questions[0]?.id }))],
    ['duplicate question', u.body([good[0], good[0], good[1]])],
    ['missing question (2 of 3)', u.body(good.slice(1))],
    ['extra answer', u.body([...good, { ...good[0], questionId: randomUUID() }])],
    ['extra field', u.body(withFirst({ correct: 0 }))],
    ['no answers', u.body([])],
    ['21 answers', u.body(Array.from({ length: 21 }, () => good[0]))],
    ['idemKey not a uuid', u.body(good, 'key-1')],
    ['idemKey missing', { answers: good }],
    ['injected id', u.body(withFirst({ questionId: "' or 1=1 --" }))],
    ['injected key', u.body(good, "'; drop table quiz_attempts; --")],
    ['extra top-level field', { ...u.body(good), right: 3 }],
    ['not an object', [1, 2]],
  ];
  for (const [name, payload] of cases) {
    const res = await u.submit(server, token, unit.id, payload);
    assert.equal(res.statusCode, 422, name);
    assert.match(String(res.headers['content-type']), /problem\+json/, name);
  }
  // Malformed JSON, prototype poisoning and an oversized body stop at the parser (400).
  assert.equal((await u.submit(server, token, unit.id, '{"idemKey":')).statusCode, 400);
  const poisoned = `{"idemKey":"${randomUUID()}","answers":[],"__proto__":{"x":1}}`;
  assert.equal((await u.submit(server, token, unit.id, poisoned)).statusCode, 400);
  const huge = u.body(good.map((a) => ({ ...a, pad: 'x'.repeat(3000) })));
  assert.equal((await u.submit(server, token, unit.id, huge)).statusCode, 400);
  // The same idemKey reused on another unit is not a replay: 422, nothing new stored.
  const key = randomUUID();
  assert.equal((await u.submit(server, token, unit.id, u.body(good, key))).statusCode, 201);
  const reused = await u.submit(server, token, other.id, u.body(u.sheet(other, 3), key));
  assert.equal(reused.statusCode, 422);
  assert.equal((await u.attemptRows(dbs)).length, 1);
  assert.equal((await u.auditRows(dbs)).length, 1);
});

test('FR-09/FR-03: another bank or another trainee never sees attempts or completions', async () => {
  const key = randomUUID();
  const a = await u.submit(server, await session(), unit.id, u.body(u.sheet(unit, 3), key));
  assert.equal(a.statusCode, 201);
  // Bank B's trainee with the same idemKey gets a new attempt of its own, not A's.
  const tokenB = await session('traineeB');
  const b = await u.submit(server, tokenB, unit.id, u.body(u.sheet(unit, 0), key));
  assert.equal(b.statusCode, 201);
  assert.notEqual(b.json().id, a.json().id);
  assert.equal(b.json().completed, false);
  for (const token of [tokenB, ...(await otherTraineeToken())]) {
    const list = unitListSchema.parse((await u.get(server, u.URL_LIST, token)).json());
    const d = unitDetailSchema.parse((await u.get(server, u.urlUnit(unit.id), token)).json());
    assert.equal(list.units.filter((x) => x.completed).length, 0);
    assert.equal(d.completed, false);
    // B sees only its own 0/3 attempt, the other trainee none: never A's 3/3.
    assert.ok(list.units.every((x) => x.best === null || x.best.right === 0));
    assert.ok(list.units.every((x) => x.attempts <= (token === tokenB ? 1 : 0)));
  }
  // At the database, bank B's transaction sees no bank A row even when asking for it by id.
  const seen = await withTenant(dbs.db, h.BANK_B, async (tx) => [
    ...(await tx`select id from quiz_attempts where id = ${a.json().id}`),
    ...(await tx`select unit_id from unit_completions where user_id = ${ids.trainee}`),
  ]);
  assert.equal(seen.length, 0);
  // And it cannot write a completion for bank A.
  await assert.rejects(
    withTenant(
      dbs.db,
      h.BANK_B,
      (tx) => tx`insert into unit_completions (tenant_id, user_id, unit_id, attempt_id)
                 values (${h.BANK_A}, ${ids.trainee}, ${String(units[5]?.id)}, ${a.json().id})`,
    ),
    /row-level security/,
  );
});

async function otherTraineeToken(): Promise<string[]> {
  const [other] = await p.addTrainees(dbs, h.BANK_A, 1);
  return [await h.insertSession(dbs, { id: String(other), bank: h.BANK_A }, clock.now)];
}
