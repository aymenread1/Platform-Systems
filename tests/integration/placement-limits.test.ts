// T-08 / FR-08 (critical): idempotency, the A-02 retake rule, concurrency, stress and history.
// Decisions: a known idemKey returns the stored attempt (200) before anything else is checked; the
// first attempt is always allowed and is the official "before program" result; a retake is
// allowed once 30 days (exactly) have passed since the latest attempt, otherwise 429 with
// Retry-After (seconds) — a time-based limit the client can wait out, not a conflict in the
// request (409 is kept for a stale question version).
// Techniques: BVA on the 30-day window (−1 ms, −1 s, −1 min, 0, +1 ms); 10 parallel same key → one
// row; 10 parallel different keys → one 201 and nine 429; stress 200 concurrent submissions of 100
// trainees in two banks; fast-check over random sheets through the API against the answer key.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { PLACEMENT_RETAKE_WAIT, placementViewSchema } from '@beh/shared';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import * as h from './helpers.ts';
import * as p from './placement-helpers.ts';

const { USERS } = h;
const dbs = h.openDbs();
const T0 = Date.parse('2026-12-01T08:00:00.000Z');
const clock: p.Clock = { now: T0 };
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
  clock.now = T0;
  await h.reset(dbs);
  ids = await h.seed(dbs);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

/** A fresh session at the current clock (sessions idle out after 30 minutes). */
const session = (k: h.UserKey = 'trainee') =>
  h.insertSession(dbs, { id: ids[k], bank: USERS[k].bank }, clock.now);
const allRight = () => p.sheet(key, () => true);
const allWrong = () => p.sheet(key, () => false);
const body = (answers: unknown, idemKey: string = randomUUID()) => ({ idemKey, answers });

test('FR-08: same idemKey twice → 201 then 200 with the original result; one row, one audit', async () => {
  const token = await session();
  const idemKey = randomUUID();
  const first = await p.submit(server, token, body(allRight(), idemKey));
  // The replay carries different answers: the stored attempt is returned unchanged.
  const again = await p.submit(server, token, body(allWrong(), idemKey));
  assert.equal(first.statusCode, 201);
  assert.equal(again.statusCode, 200);
  assert.deepEqual(again.json(), first.json());
  assert.equal((await p.attemptRows(dbs)).length, 1);
  assert.equal((await p.auditRows(dbs)).length, 1);
});

test('FR-08: concurrency — 10 parallel submissions with one idemKey → exactly one row', async () => {
  const token = await session();
  const idemKey = randomUUID();
  const res = await Promise.all(
    Array.from({ length: 10 }, () => p.submit(server, token, body(allRight(), idemKey))),
  );
  const codes = res.map((r) => r.statusCode).sort();
  assert.deepEqual(codes, [200, 200, 200, 200, 200, 200, 200, 200, 200, 201]);
  assert.equal(new Set(res.map((r) => r.json().id)).size, 1);
  assert.equal((await p.attemptRows(dbs)).length, 1);
  assert.equal((await p.auditRows(dbs)).length, 1);
});

test('FR-08/A-02: concurrency — 10 parallel first attempts with different keys → one 201, nine 429', async () => {
  const token = await session();
  const res = await Promise.all(
    Array.from({ length: 10 }, () => p.submit(server, token, body(allRight()))),
  );
  const codes = res.map((r) => r.statusCode).sort();
  assert.deepEqual(codes, [201, 429, 429, 429, 429, 429, 429, 429, 429, 429]);
  assert.equal((await p.attemptRows(dbs)).length, 1);
});

test('FR-08/A-02: BVA on the 30-day window — refused up to 30 d − 1 ms, allowed at exactly 30 d', async () => {
  const first = await p.submit(server, await session(), body(allWrong()));
  assert.equal(first.statusCode, 201);
  const cases: Array<[string, number, number, number | null]> = [
    ['+1 ms', 1, 429, (30 * p.DAY) / 1000],
    ['29 d', 29 * p.DAY, 429, p.DAY / 1000],
    ['29 d 23 h 59 m', 30 * p.DAY - h.MIN, 429, 60],
    ['30 d − 1 s', 30 * p.DAY - 1000, 429, 1],
    ['30 d − 1 ms', 30 * p.DAY - 1, 429, 1],
    ['30 d', 30 * p.DAY, 201, null],
    ['30 d + 1 ms (just retook)', 30 * p.DAY + 1, 429, (30 * p.DAY) / 1000],
  ];
  for (const [name, offset, status, retryAfter] of cases) {
    clock.now = T0 + offset;
    const token = await session();
    const view = placementViewSchema.parse((await p.view(server, token)).json());
    assert.equal(view.status.canAttempt, status === 201, name);
    const res = await p.submit(server, token, body(allRight()));
    assert.equal(res.statusCode, status, name);
    if (status === 429) {
      assert.equal(res.json().type, PLACEMENT_RETAKE_WAIT, name);
      assert.equal(res.headers['retry-after'], String(retryAfter), name);
      assert.equal(view.status.nextAttemptAt !== null, true, name);
    }
  }
  assert.equal((await p.attemptRows(dbs)).length, 2);
});

test('FR-08/A-02: after a retake the first attempt stays official; replaying its key returns it', async () => {
  const idemKey = randomUUID();
  const first = await p.submit(server, await session(), body(allWrong(), idemKey));
  clock.now = T0 + 30 * p.DAY;
  const token = await session();
  const second = await p.submit(server, token, body(allRight()));
  assert.equal(second.statusCode, 201);
  assert.equal(second.json().official, false);
  const status = placementViewSchema.parse((await p.view(server, token)).json()).status;
  assert.equal(status.attempts, 2);
  const f = first.json();
  assert.deepEqual(status.official, { id: f.id, score: f.score, level: f.level, at: f.at });
  assert.equal(status.official?.score, 0);
  assert.equal(status.latest?.score, 100);
  assert.equal(status.nextAttemptAt, new Date(T0 + 60 * p.DAY).toISOString());
  const replay = await p.submit(server, token, body(allRight(), idemKey));
  assert.equal(replay.statusCode, 200);
  assert.deepEqual(replay.json(), first.json());
  const audits = await p.auditRows(dbs);
  assert.deepEqual(
    audits.map((a) => a.meta.official),
    [true, false],
  );
});

test('FR-08: stress — 200 concurrent submissions of 100 trainees in two banks (2 each, one key)', async () => {
  const a = await p.addTrainees(dbs, h.BANK_A, 50);
  const b = await p.addTrainees(dbs, h.BANK_B, 50);
  const users = [...a.map((id) => [id, h.BANK_A]), ...b.map((id) => [id, h.BANK_B])];
  const tokens = await Promise.all(
    users.map(([id, bank]) =>
      h.insertSession(dbs, { id: String(id), bank: String(bank) }, clock.now),
    ),
  );
  const keys = users.map(() => randomUUID());
  const started = performance.now();
  const res = await Promise.all(
    [...tokens, ...tokens].map((t, i) =>
      p.submit(
        server,
        t,
        body(
          p.sheet(key, (q) => (q + i) % 2 === 0),
          keys[i % tokens.length],
        ),
      ),
    ),
  );
  const ms = performance.now() - started;
  assert.ok(res.every((r) => r.statusCode === 201 || r.statusCode === 200));
  assert.equal(res.filter((r) => r.statusCode === 201).length, 100);
  const rows = await p.attemptRows(dbs);
  assert.equal(rows.length, 100);
  const bankOf = new Map(users.map(([id, bank]) => [String(id), String(bank)]));
  assert.ok(rows.every((r) => bankOf.get(String(r.user_id)) === r.tenant_id));
  assert.ok(ms < 30_000, `200 submissions took ${Math.round(ms)} ms`);
});

test('FR-08: property — any sheet through the API scores as the answer key says', async () => {
  const total = key.reduce((s, q) => s + q.weight, 0);
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.nat({ max: 5 }), { minLength: key.length, maxLength: key.length }),
      async (picks) => {
        clock.now += 30 * p.DAY;
        const answers = key.map((q, i) => ({
          questionId: q.id,
          version: q.version,
          answerIndex: (picks[i] as number) % q.options,
        }));
        const res = await p.submit(server, await session(), body(answers));
        assert.equal(res.statusCode, 201);
        const earned = key.reduce(
          (s, q, i) => s + (answers[i]?.answerIndex === q.correct ? q.weight : 0),
          0,
        );
        const expected = Math.floor((200 * earned + total) / (2 * total));
        assert.equal(res.json().score, expected);
        assert.ok(res.json().score >= 0 && res.json().score <= 100);
      },
    ),
    { numRuns: 25 },
  );
});

test('FR-08: a republished question never changes a stored attempt; grading uses the version shown', async () => {
  const item = randomUUID();
  const v1 = { text: 'Temp?', options: ['a', 'b', 'c'], correct: 0, weight: 5 };
  await dbs.owner`insert into content_items (id, kind, position) values (${item}, 'placement_q', 50)`;
  await dbs.owner`insert into content_versions (item_id, version, status, body)
                  values (${item}, 1, 'published', ${dbs.owner.json(v1)})`;
  try {
    const key13 = await p.answerKey(dbs);
    assert.equal(key13.length, 13);
    const first = await p.submit(server, await session(), body(p.sheet(key13, () => true)));
    assert.equal(first.json().score, 100);
    // T-23 path: archive v1, publish v2 with another answer and weight.
    await dbs.owner`update content_versions set status = 'archived' where item_id = ${item}`;
    await dbs.owner`insert into content_versions (item_id, version, status, body)
                    values (${item}, 2, 'published', ${dbs.owner.json({ ...v1, correct: 2, weight: 1 })})`;
    clock.now = T0 + 30 * p.DAY;
    const token = await session();
    const [row] = await p.attemptRows(dbs);
    assert.equal(row?.score, 100);
    assert.ok(
      row?.answers.some(
        (a: { questionId: string; version: number }) => a.questionId === item && a.version === 1,
      ),
    );
    const status = placementViewSchema.parse((await p.view(server, token)).json()).status;
    assert.equal(status.official?.score, 100);
    // The old version shown before the edit is now stale (409); the new one is graded as v2.
    const old = p.sheet(key13, () => true);
    assert.equal((await p.submit(server, token, body(old))).statusCode, 409);
    const key2 = await p.answerKey(dbs);
    const res = await p.submit(
      server,
      token,
      body(key2.map((q, i) => ({ ...old[i], version: q.version }))),
    );
    assert.equal(res.statusCode, 201);
    assert.equal(res.json().score, Math.floor((200 * 26 + 27) / 54));
  } finally {
    await dbs.owner.begin(async (tx) => {
      await tx`alter table content_versions disable trigger content_versions_guard`;
      await tx`delete from content_versions where item_id = ${item}`;
      await tx`alter table content_versions enable trigger content_versions_guard`;
      await tx`delete from content_items where id = ${item}`;
    });
  }
});
