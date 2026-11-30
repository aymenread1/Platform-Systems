// T-09 / FR-09 (critical): idempotency, permanent completion, concurrency, stress, properties and a
// republished question (409 stale, the old attempt unchanged).
// Decisions: a known idemKey returns the stored attempt (200) with its corrections re-read from the
// exact question versions graded and the unit's completion state now; completion is written once
// by the first attempt with ≥ ⌈⅔⌉ right and never removed.
// Worst case over the interacting variables (right count per attempt × prior completion state ×
// attempt order): every sequence of three attempts with 0–3 right each (4³ = 64 sequences, 192
// submissions) covers each right count after each prior state (never attempted, attempted but not
// completed, completed) at positions 1–3; after every step completion must equal "some attempt so
// far had ≥ 2 right", attempts = submissions, and best/last must match.
// fast-check: for any sequence of 1–6 attempts, completion is monotonic, right ≤ total, attempts
// count = submissions, and there is at most one completion row.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { QUIZ_STALE, quizResultSchema, unitListSchema } from '@beh/shared';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import * as h from './helpers.ts';
import * as p from './placement-helpers.ts';
import * as u from './units-helpers.ts';

const dbs = h.openDbs();
const clock: p.Clock = { now: Date.parse('2026-12-01T08:00:00.000Z') };
let server: FastifyInstance;
let unit: u.UnitKey;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  unit = (await u.unitKeys(dbs))[0] as u.UnitKey;
  server = await p.buildServer(dbs, clock);
});
beforeEach(async () => {
  await h.reset(dbs);
  await h.seed(dbs);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

/** A fresh trainee of `bank` and a session for them. */
async function newTrainee(bank = h.BANK_A): Promise<{ id: string; token: string }> {
  const [id] = await p.addTrainees(dbs, bank, 1);
  return { id: String(id), token: await h.insertSession(dbs, { id: String(id), bank }, clock.now) };
}

async function unitRow(token: string) {
  const list = unitListSchema.parse((await u.get(server, u.URL_LIST, token)).json());
  return list.units.find((x) => x.id === unit.id);
}

test('FR-09: same idemKey twice → 201 then 200 with the same result and corrections; one row', async () => {
  const { token } = await newTrainee();
  const key = randomUUID();
  const first = await u.submit(server, token, unit.id, u.body(u.sheet(unit, 1), key));
  const again = await u.submit(server, token, unit.id, u.body(u.sheet(unit, 3), key));
  assert.equal(first.statusCode, 201);
  assert.equal(again.statusCode, 200);
  assert.deepEqual(again.json(), first.json());
  assert.equal(quizResultSchema.parse(again.json()).corrections.length, 3);
  assert.equal((await u.attemptRows(dbs)).length, 1);
  assert.equal((await u.auditRows(dbs)).length, 1);
});

test('FR-09: completion is permanent — 3/3 then 0/3 and 1/3 stay completed; best 3/3, last 1/3', async () => {
  const { token } = await newTrainee();
  const key = randomUUID();
  const first = quizResultSchema.parse(
    (await u.submit(server, token, unit.id, u.body(u.sheet(unit, 3), key))).json(),
  );
  for (const right of [0, 1]) {
    clock.now += 10;
    const r = quizResultSchema.parse(
      (await u.submit(server, token, unit.id, u.body(u.sheet(unit, right)))).json(),
    );
    assert.deepEqual([r.passed, r.completed], [false, true]);
  }
  const row = await unitRow(token);
  assert.equal(row?.completed, true);
  assert.equal(row?.completedAt, first.at);
  assert.equal(row?.attempts, 3);
  assert.deepEqual(row?.best, { right: 3, total: 3 });
  assert.deepEqual([row?.last?.right, row?.last?.total], [1, 3]);
  const completions = await u.completionRows(dbs);
  assert.equal(completions.length, 1);
  assert.equal(completions[0]?.attempt_id, first.id);
  // The replay of the first key still reports it as passed and the unit completed.
  const replay = await u.submit(server, token, unit.id, u.body(u.sheet(unit, 0), key));
  assert.equal(replay.statusCode, 200);
  assert.deepEqual(replay.json(), first);
  assert.deepEqual(
    (await u.auditRows(dbs)).map((a) => a.meta.completedNow),
    [true, false, false],
  );
});

test('FR-09: concurrency — 10 parallel submissions with one idemKey → exactly one row', async () => {
  const { token } = await newTrainee();
  const key = randomUUID();
  const res = await Promise.all(
    Array.from({ length: 10 }, () =>
      u.submit(server, token, unit.id, u.body(u.sheet(unit, 3), key)),
    ),
  );
  assert.deepEqual(
    res.map((r) => r.statusCode).sort(),
    [200, 200, 200, 200, 200, 200, 200, 200, 200, 201],
  );
  assert.equal(new Set(res.map((r) => r.json().id)).size, 1);
  assert.equal((await u.attemptRows(dbs)).length, 1);
  assert.equal((await u.completionRows(dbs)).length, 1);
  assert.equal((await u.auditRows(dbs)).length, 1);
});

test('FR-09: concurrency — 10 parallel passing attempts with different keys → 10 rows, 1 completion', async () => {
  const { token } = await newTrainee();
  const res = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      u.submit(server, token, unit.id, u.body(u.sheet(unit, 2 + (i % 2)))),
    ),
  );
  assert.ok(res.every((r) => r.statusCode === 201 && r.json().completed === true));
  assert.equal((await u.attemptRows(dbs)).length, 10);
  assert.equal((await u.completionRows(dbs)).length, 1);
  const audits = await u.auditRows(dbs);
  assert.equal(audits.filter((a) => a.meta.completedNow).length, 1);
  assert.equal((await unitRow(token))?.attempts, 10);
});

test('FR-09: worst case 4³ — every sequence of three attempts (0–3 right each) through the API', async () => {
  let checked = 0;
  for (let s = 0; s < 64; s++) {
    const seq = [s % 4, Math.floor(s / 4) % 4, Math.floor(s / 16)];
    const { token } = await newTrainee();
    let completedSoFar = false;
    let best = -1;
    for (const [i, right] of seq.entries()) {
      // A trainee's attempts are ordered by time: each one a few ms after the previous.
      clock.now += 10;
      const res = await u.submit(server, token, unit.id, u.body(u.sheet(unit, right)));
      assert.equal(res.statusCode, 201, `${seq} #${i}`);
      completedSoFar ||= right >= 2;
      best = Math.max(best, right);
      const r = quizResultSchema.parse(res.json());
      assert.deepEqual([r.right, r.passed, r.completed], [right, right >= 2, completedSoFar]);
      const row = await unitRow(token);
      assert.equal(row?.completed, completedSoFar, `${seq} #${i}`);
      assert.equal(row?.attempts, i + 1);
      assert.deepEqual(row?.best, { right: best, total: 3 });
      assert.equal(row?.last?.right, right);
      checked++;
    }
  }
  assert.equal(checked, 192);
  const expected = Array.from({ length: 64 }, (_, s) =>
    [s % 4, Math.floor(s / 4) % 4, Math.floor(s / 16)].some((r) => r >= 2),
  ).filter(Boolean).length;
  assert.equal((await u.completionRows(dbs)).length, expected);
  assert.equal((await u.attemptRows(dbs)).length, 192);
});

test('FR-09: property — completion monotonic, right ≤ total, attempts = submissions, ≤ 1 completion', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 6 }),
      async (seq) => {
        const { id, token } = await newTrainee();
        let was = false;
        for (const right of seq) {
          clock.now += 10;
          const r = quizResultSchema.parse(
            (await u.submit(server, token, unit.id, u.body(u.sheet(unit, right)))).json(),
          );
          assert.ok(r.right <= r.total);
          assert.ok(!was || r.completed, 'a completed unit never becomes incomplete');
          was = r.completed;
        }
        const row = await unitRow(token);
        assert.equal(row?.attempts, seq.length);
        assert.equal(
          row?.completed,
          seq.some((r) => r >= 2),
        );
        const mine = (await u.completionRows(dbs)).filter((c) => c.user_id === id);
        assert.equal(mine.length, row?.completed ? 1 : 0);
      },
    ),
    { numRuns: 25 },
  );
});

test('FR-09: stress — 200 concurrent submissions of 100 trainees in two banks (2 each, distinct keys)', async () => {
  const a = await p.addTrainees(dbs, h.BANK_A, 50);
  const b = await p.addTrainees(dbs, h.BANK_B, 50);
  const users = [...a.map((id) => [id, h.BANK_A]), ...b.map((id) => [id, h.BANK_B])];
  const tokens = await Promise.all(
    users.map(([id, bank]) =>
      h.insertSession(dbs, { id: String(id), bank: String(bank) }, clock.now),
    ),
  );
  const started = performance.now();
  const res = await Promise.all(
    [...tokens, ...tokens].map((t, i) =>
      u.submit(server, t, unit.id, u.body(u.sheet(unit, i < tokens.length ? 3 : i % 4))),
    ),
  );
  const ms = performance.now() - started;
  assert.ok(res.every((r) => r.statusCode === 201));
  assert.ok(res.every((r) => r.json().completed === true));
  const rows = await u.attemptRows(dbs);
  assert.equal(rows.length, 200);
  const bankOf = new Map(users.map(([id, bank]) => [String(id), String(bank)]));
  assert.ok(rows.every((r) => bankOf.get(String(r.user_id)) === r.tenant_id));
  const completions = await u.completionRows(dbs);
  assert.equal(completions.length, 100);
  assert.ok(completions.every((c) => bankOf.get(String(c.user_id)) === c.tenant_id));
  assert.ok(ms < 30_000, `200 submissions took ${Math.round(ms)} ms`);
});

test('FR-09: a republished question → 409 stale; the new version is graded; old attempt unchanged', async () => {
  const { token } = await newTrainee();
  const first = await u.submit(server, token, unit.id, u.body(u.sheet(unit, 3)));
  assert.equal(first.statusCode, 201);
  const q = unit.questions[2] as u.QuizKey;
  const [cur] = await dbs.owner`select body from content_versions
                                where item_id = ${q.id} and status = 'published'`;
  const moved = { ...cur?.body, correct: (q.correct + 1) % q.options };
  try {
    await dbs.owner`update content_versions set status = 'archived'
                    where item_id = ${q.id} and version = ${q.version}`;
    await dbs.owner`insert into content_versions (item_id, version, status, body)
                    values (${q.id}, ${q.version + 1}, 'published', ${dbs.owner.json(moved)})`;
    const stale = await u.submit(server, token, unit.id, u.body(u.sheet(unit, 3)));
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().type, QUIZ_STALE);
    const fresh = (await u.unitKeys(dbs))[0] as u.UnitKey;
    const res = quizResultSchema.parse(
      (await u.submit(server, token, unit.id, u.body(u.sheet(fresh, 3)))).json(),
    );
    assert.equal(res.right, 3);
    assert.equal(res.corrections[2]?.rightIndex, moved.correct);
    const rows = await u.attemptRows(dbs);
    assert.equal(rows.length, 2);
    const old = rows.find((r) => r.id === first.json().id);
    assert.equal(old?.correct, 3);
    assert.equal(old?.answers[2].version, q.version);
  } finally {
    await dbs.owner.begin(async (tx) => {
      await tx`alter table content_versions disable trigger content_versions_guard`;
      await tx`delete from content_versions where item_id = ${q.id} and version > ${q.version}`;
      await tx`update content_versions set status = 'published' where item_id = ${q.id}`;
      await tx`alter table content_versions enable trigger content_versions_guard`;
    });
  }
});
