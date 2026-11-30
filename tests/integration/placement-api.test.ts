// T-08 / FR-08 (critical): placement API — what the browser gets, grading on the server, and the
// negative security cases.
// Techniques: equivalence classes of the response (no answer data leaks); BVA of the real
// 12-question test on every level threshold (weights 8/9, 15/16, 21/22 of 26 → 31/35, 58/62, 81/85);
// decision table of invalid sheets (each → 422 and nothing stored); role matrix (401/403);
// cross-bank and cross-user isolation; stale version → 409.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { ANSWER_FIELDS, PLACEMENT_STALE, placementViewSchema } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as h from './helpers.ts';
import * as p from './placement-helpers.ts';

const { USERS } = h;
const dbs = h.openDbs();
const clock: p.Clock = { now: Date.parse('2026-12-01T08:00:00.000Z') };
let ids: Record<h.UserKey, string>;
let server: FastifyInstance;
let key: p.KeyRow[];

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  key = await p.answerKey(dbs);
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

const session = (k: h.UserKey) =>
  h.insertSession(dbs, { id: ids[k], bank: USERS[k].bank }, clock.now);
const allRight = () => p.sheet(key, () => true);
const body = (answers: unknown, idemKey: unknown = randomUUID()) => ({ idemKey, answers });

test('FR-08: GET — 12 published questions in order, public form, nothing that reveals an answer', async () => {
  const res = await p.view(server, await session('trainee'));
  assert.equal(res.statusCode, 200);
  const v = placementViewSchema.parse(res.json());
  assert.equal(v.questions.length, 12);
  assert.deepEqual(
    v.questions.map((q) => q.id),
    key.map((q) => q.id),
  );
  assert.equal(v.questions.filter((q) => q.listen).length, 1);
  for (const field of [...ANSWER_FIELDS, 'answer', 'is_correct', 'isCorrect']) {
    assert.ok(!res.body.includes(`"${field}"`), field);
  }
  assert.deepEqual(v.status, {
    official: null,
    latest: null,
    attempts: 0,
    canAttempt: true,
    nextAttemptAt: null,
  });
});

test('FR-08: role matrix — no session 401, manager/bank admin/platform admin 403, trainee 2xx', async () => {
  const cases: Array<[h.UserKey | 'none', number, number]> = [
    ['none', 401, 401],
    ['manager', 403, 403],
    ['admin', 403, 403],
    ['platform', 403, 403],
    ['trainee', 200, 201],
  ];
  for (const [who, getStatus, postStatus] of cases) {
    const token = who === 'none' ? undefined : await session(who);
    assert.equal((await p.view(server, token)).statusCode, getStatus, `${who} GET`);
    assert.equal((await p.submit(server, token, body(allRight()))).statusCode, postStatus, who);
  }
  assert.equal((await p.attemptRows(dbs)).length, 1);
});

test('FR-08: all right → 201, 100 C1, official; stored per answer with id and version; audited', async () => {
  const res = await p.submit(server, await session('trainee'), body(allRight()));
  assert.equal(res.statusCode, 201);
  const r = res.json();
  assert.equal(r.score, 100);
  assert.equal(r.level, 'C1');
  assert.equal(r.official, true);
  for (const field of ANSWER_FIELDS) assert.ok(!res.body.includes(`"${field}"`), field);
  const [row] = await p.attemptRows(dbs);
  assert.equal(row?.id, r.id);
  assert.equal(row?.tenant_id, h.BANK_A);
  assert.equal(row?.user_id, ids.trainee);
  assert.deepEqual(
    row?.answers,
    key.map((q) => ({ questionId: q.id, version: q.version, answerIndex: q.correct })),
  );
  const audits = await p.auditRows(dbs);
  assert.equal(audits.length, 1);
  assert.equal(audits[0]?.actor_id, ids.trainee);
  assert.equal(audits[0]?.target, `placement_attempt:${r.id}`);
  assert.deepEqual(audits[0]?.meta, { score: 100, level: 'C1', official: true });
});

test('FR-08: BVA on the real test — earned weight → score → level at every threshold', async () => {
  const total = key.reduce((s, q) => s + q.weight, 0);
  assert.equal(total, 26);
  const table: Array<[number, number, string]> = [
    [0, 0, 'A2'],
    [8, 31, 'A2'],
    [9, 35, 'B1'],
    [15, 58, 'B1'],
    [16, 62, 'B2'],
    [21, 81, 'B2'],
    [22, 85, 'C1'],
    [26, 100, 'C1'],
  ];
  for (const [earned, score, level] of table) {
    const [u] = await p.addTrainees(dbs, h.BANK_A, 1);
    const token = await h.insertSession(dbs, { id: String(u), bank: h.BANK_A }, clock.now);
    const right = p.pickWeight(key, earned);
    const res = await p.submit(server, token, body(p.sheet(key, (i) => right.has(i))));
    assert.equal(res.statusCode, 201, String(earned));
    assert.equal(res.json().score, score, String(earned));
    assert.equal(res.json().level, level, String(earned));
  }
});

test('FR-08: decision table of invalid sheets — each 422 and nothing stored', async () => {
  const token = await session('trainee');
  const good = allRight();
  const q0 = key[0] as p.KeyRow;
  const withFirst = (patch: Record<string, unknown>) => [
    { ...good[0], ...patch },
    ...good.slice(1),
  ];
  const [quiz] = await dbs.owner`select id from content_published where kind = 'quiz_q' limit 1`;
  const cases: Array<[string, unknown]> = [
    ['index = option count', body(withFirst({ answerIndex: q0.options }))],
    ['index −1', body(withFirst({ answerIndex: -1 }))],
    ['index 6', body(withFirst({ answerIndex: 6 }))],
    ['index 1.5', body(withFirst({ answerIndex: 1.5 }))],
    ['index "1"', body(withFirst({ answerIndex: '1' }))],
    ['index null', body(withFirst({ answerIndex: null }))],
    ['version 0', body(withFirst({ version: 0 }))],
    ['unknown question', body(withFirst({ questionId: randomUUID() }))],
    ['a quiz question id', body(withFirst({ questionId: String(quiz?.id) }))],
    ['duplicate question', body([good[0], ...good.slice(0, 11)])],
    ['missing question', body(good.slice(1))],
    ['extra answer', body([...good, { ...good[0], questionId: randomUUID() }])],
    ['extra field', body(withFirst({ correct: 0 }))],
    ['no answers', body([])],
    ['51 answers', body(Array.from({ length: 51 }, () => good[0]))],
    ['answers not an array', body({ 0: good[0] })],
    ['idemKey not a uuid', body(good, 'key-1')],
    ['idemKey missing', { answers: good }],
    ['injected id', body(withFirst({ questionId: "' or 1=1 --" }))],
    ['injected key', body(good, "'; drop table placement_attempts; --")],
    ['extra top-level field', { ...body(good), score: 100 }],
    ['not an object', [1, 2]],
  ];
  for (const [name, payload] of cases) {
    const res = await p.submit(server, token, payload);
    assert.equal(res.statusCode, 422, name);
    assert.match(String(res.headers['content-type']), /problem\+json/, name);
  }
  // Malformed JSON, a __proto__ key (prototype poisoning) and a body over 16 KB stop at the
  // parser (400), like on every other endpoint.
  assert.equal((await p.submit(server, token, '{"idemKey":')).statusCode, 400);
  const poisoned = `{"idemKey":"${randomUUID()}","answers":[],"__proto__":{"x":1}}`;
  assert.equal((await p.submit(server, token, poisoned)).statusCode, 400);
  const huge = body(good.map((a) => ({ ...a, pad: 'x'.repeat(2000) })));
  assert.equal((await p.submit(server, token, huge)).statusCode, 400);
  assert.equal((await p.attemptRows(dbs)).length, 0);
  assert.equal((await p.auditRows(dbs)).length, 0);
});

test('FR-08: an answer for a draft question → 422; a republished question → 409 stale', async () => {
  const token = await session('trainee');
  const draftId = randomUUID();
  const draftBody = { text: 'Draft?', options: ['a', 'b'], correct: 0, weight: 1 };
  await dbs.owner`insert into content_items (id, kind, position) values (${draftId}, 'placement_q', 99)`;
  await dbs.owner`insert into content_versions (item_id, version, status, body)
                  values (${draftId}, 1, 'draft', ${dbs.owner.json(draftBody)})`;
  try {
    const good = allRight();
    // Answering the draft in place of a question, or in addition to all of them: both 422.
    const instead = [
      { ...good[0], questionId: draftId, version: 1, answerIndex: 0 },
      ...good.slice(1),
    ];
    const extra = [...good, { questionId: draftId, version: 1, answerIndex: 0 }];
    assert.equal((await p.submit(server, token, body(instead))).statusCode, 422);
    assert.equal((await p.submit(server, token, body(extra))).statusCode, 422);
    const listed = placementViewSchema.parse((await p.view(server, token)).json());
    assert.ok(!listed.questions.some((q) => q.id === draftId));
  } finally {
    await dbs.owner`delete from content_versions where item_id = ${draftId}`;
    await dbs.owner`delete from content_items where id = ${draftId}`;
  }
  const good = allRight();
  const stale = [{ ...good[0], version: (key[0] as p.KeyRow).version + 1 }, ...good.slice(1)];
  const res = await p.submit(server, token, body(stale));
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().type, PLACEMENT_STALE);
  assert.equal((await p.attemptRows(dbs)).length, 0);
});

test('FR-08/FR-03: another bank never sees or reuses an attempt; listing shows only own', async () => {
  const idemKey = randomUUID();
  const a = await p.submit(server, await session('trainee'), body(allRight(), idemKey));
  assert.equal(a.statusCode, 201);
  // Bank B's trainee with the very same idempotency key gets a new attempt of its own, not A's.
  const tokenB = await session('traineeB');
  const b = await p.submit(
    server,
    tokenB,
    body(
      p.sheet(key, () => false),
      idemKey,
    ),
  );
  assert.equal(b.statusCode, 201);
  assert.notEqual(b.json().id, a.json().id);
  assert.equal(b.json().score, 0);
  const viewB = placementViewSchema.parse((await p.view(server, tokenB)).json());
  assert.equal(viewB.status.attempts, 1);
  assert.equal(viewB.status.latest?.id, b.json().id);
  // A second trainee of bank A sees none of the first trainee's attempts.
  const [other] = await p.addTrainees(dbs, h.BANK_A, 1);
  const tokenOther = await h.insertSession(dbs, { id: String(other), bank: h.BANK_A }, clock.now);
  const viewOther = placementViewSchema.parse((await p.view(server, tokenOther)).json());
  assert.equal(viewOther.status.attempts, 0);
  assert.equal(viewOther.status.official, null);
  assert.ok(!JSON.stringify(viewOther).includes(a.json().id));
  // At the database, bank B's transaction sees no bank A row even when asking for it by id.
  const seen = await withTenant(
    dbs.db,
    h.BANK_B,
    (tx) => tx`select id from placement_attempts where id = ${a.json().id}`,
  );
  assert.equal(seen.length, 0);
});
