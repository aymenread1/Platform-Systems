// T-19 / T-20 (FR-18, FR-19, FR-20) critical: concurrency and stress — 10 parallel starts give
// one attempt; 10 parallel passing submissions give one graded attempt and exactly one
// certificate (one serial, one audit row each); fast-check over random interleavings of
// start / submit (pass or fail) / clock moves for two trainees keeps «at most one certificate,
// at most 3 attempts, certificate ⇔ a passing submission»; 200 concurrent verifications all
// answer 200 with the same page.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import * as f from './final-helpers.ts';
import * as h from './helpers.ts';
import * as p from './placement-helpers.ts';
import * as s from './stress-helpers.ts';

const dbs = h.openDbs();
const T0 = Date.parse('2026-12-01T08:00:00.000Z');
const clock: p.Clock = { now: T0 };
let server: FastifyInstance;
let api: f.Api;
let key: Map<string, f.KeyRow>;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  key = await f.answerKey(dbs);
  server = await p.buildServer(dbs, clock);
  api = { server, dbs, clock };
});
beforeEach(async () => {
  clock.now = T0;
  await h.reset(dbs);
  await h.seed(dbs);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

test('FR-18: 10 parallel starts → one attempt (one 201, nine 200 with the same id)', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  const all = await Promise.all(Array.from({ length: 10 }, () => f.start(api, t)));
  const codes = all.map((r) => r.res.statusCode).sort();
  assert.deepEqual(codes, [200, 200, 200, 200, 200, 200, 200, 200, 200, 201]);
  assert.equal(new Set(all.map((r) => r.attempt?.id)).size, 1);
  assert.equal((await f.attemptRows(dbs)).length, 1);
  assert.equal((await f.auditRows(dbs, 'final.start')).length, 1);
});

test('FR-19: 10 parallel passing submissions → one grading, exactly one certificate and serial', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  const { attempt } = await f.start(api, t);
  assert.ok(attempt);
  const sheet = f.sheetFor(attempt, key, 45);
  const all = await Promise.all(
    Array.from({ length: 10 }, () => f.submit(api, t, attempt.id, sheet)),
  );
  assert.deepEqual(
    all.map((r) => r.statusCode).sort(),
    [200, 200, 200, 200, 200, 200, 200, 200, 200, 201],
  );
  assert.equal(new Set(all.map((r) => r.body)).size, 1, 'every answer is the same result');
  const certs = await f.certRows(dbs);
  assert.equal(certs.length, 1);
  assert.equal(all[0]?.json().certificate, certs[0]?.serial);
  assert.equal((await f.auditRows(dbs, 'certificate.issue')).length, 1);
  assert.equal((await f.auditRows(dbs, 'final.submit')).length, 1);
});

type Cmd = { op: 'start' } | { op: 'submit'; weight: number } | { op: 'wait'; ms: number };

const cmd = fc.oneof(
  fc.constant<Cmd>({ op: 'start' }),
  fc.integer({ min: 0, max: 50 }).map<Cmd>((weight) => ({ op: 'submit', weight })),
  fc.constantFrom(10 * f.MIN, 41 * f.MIN + 1000, f.DAY).map<Cmd>((ms) => ({ op: 'wait', ms })),
);

async function run(u: f.User, c: Cmd, open: Map<string, string>): Promise<void> {
  if (c.op === 'wait') return;
  if (c.op === 'start') {
    const { attempt } = await f.start(api, u);
    if (attempt) open.set(u.id, attempt.id);
    return;
  }
  const id = open.get(u.id);
  if (!id) return;
  const view = (await f.call(api, u, 'GET', f.URL_VIEW)).json();
  if (!view.open) return;
  await f.submit(api, u, id, f.sheetFor(view.open, key, c.weight));
}

test('FR-18/FR-19 property: any interleaving keeps ≤ 1 certificate, ≤ 3 attempts, certificate ⇔ a pass', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.tuple(cmd, cmd), { minLength: 1, maxLength: 8 }),
      async (steps) => {
        clock.now = T0;
        const users = [await f.trainee(dbs, h.BANK_A, 7), await f.trainee(dbs, h.BANK_A, 7)];
        const open = new Map<string, string>();
        for (const [a, b] of steps) {
          // both trainees act at the same moment, each command possibly twice (a double click)
          await Promise.all([run(users[0] as f.User, a, open), run(users[1] as f.User, b, open)]);
          await Promise.all([run(users[0] as f.User, a, open), run(users[1] as f.User, b, open)]);
          clock.now += Math.max(a.op === 'wait' ? a.ms : 0, b.op === 'wait' ? b.ms : 0) + 1000;
        }
        const attempts = await f.attemptRows(dbs);
        const certs = await f.certRows(dbs);
        for (const u of users) {
          const mine = attempts.filter((r) => r.user_id === u.id);
          assert.ok(mine.length <= 3, 'at most 3 attempts');
          const passed = mine.some((r) => r.score !== null && r.score >= 70);
          const held = certs.filter((c) => c.user_id === u.id);
          assert.equal(held.length, passed ? 1 : 0, 'certificate iff a passing submission');
        }
      },
    ),
    { numRuns: 12 },
  );
});

test('FR-20: stress — 200 concurrent verifications (distinct addresses) all 200 with the same page', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  await f.takeFinal(api, t, key, 50);
  const path = (await f.call(api, t, 'GET', f.URL_CERT)).json().verifyPath;
  const all = await Promise.all(
    Array.from({ length: 200 }, (_, i) => f.verify(api, path, `10.9.${i >> 8}.${i & 255}`)),
  );
  assert.ok(all.every((r) => r.statusCode === 200));
  assert.equal(new Set(all.map((r) => r.body)).size, 1);
});

// FIX-04 / gate D-21: the start and submit races at 200 requests at once (stress-helpers.ts).
test('FR-18: stress — 200 parallel starts → one attempt (one 201, 199 × 200 with the same id)', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  const all = await s.burst(s.STRESS, async () => {
    const res = await s.served(() => f.call(api, t, 'POST', f.URL_START));
    return { res, id: res.statusCode < 300 ? String(res.json().id) : null };
  });
  assert.deepEqual(s.tally(all.map((x) => x.res)), { 200: 199, 201: 1 });
  assert.equal(new Set(all.map((x) => x.id)).size, 1);
  assert.equal((await f.attemptRows(dbs)).length, 1);
  assert.equal((await f.auditRows(dbs, 'final.start')).length, 1);
});

test('FR-19: stress — 200 parallel passing submissions → one grading, exactly one certificate', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  const { attempt } = await f.start(api, t);
  assert.ok(attempt);
  const sheet = f.sheetFor(attempt, key, 45);
  const all = await s.burst(s.STRESS, () => s.served(() => f.submit(api, t, attempt.id, sheet)));
  assert.deepEqual(s.tally(all), { 200: 199, 201: 1 });
  assert.equal(new Set(all.map((r) => r.body)).size, 1, 'every answer is the same result');
  const certs = await f.certRows(dbs);
  assert.equal(certs.length, 1);
  assert.equal(all[0]?.json().certificate, certs[0]?.serial);
  assert.equal((await f.auditRows(dbs, 'certificate.issue')).length, 1);
  assert.equal((await f.auditRows(dbs, 'final.submit')).length, 1);
});

test('FR-19: stress — 200 trainees pass at once → 200 certificates, 200 distinct serials', async () => {
  // Bank A seats 100 by default: room for 200 more trainees (beforeEach reseeds it).
  await h.unrestricted(
    dbs,
    ['tenants'],
    (tx) => tx`update tenants set seat_limit = 1000 where id = ${h.BANK_A}`,
  );
  const people: f.User[] = [];
  for (let i = 0; i < s.STRESS; i++) people.push(await f.trainee(dbs, h.BANK_A, 7));
  const started = await s.burst(s.STRESS, (i) => f.start(api, people[i] as f.User));
  const all = await s.burst(s.STRESS, (i) => {
    const attempt = started[i]?.attempt;
    assert.ok(attempt);
    return s.served(() =>
      f.submit(api, people[i] as f.User, attempt.id, f.sheetFor(attempt, key, 45)),
    );
  });
  assert.deepEqual(s.tally(all), { 201: 200 });
  const certs = await f.certRows(dbs);
  assert.equal(certs.length, 200);
  assert.equal(new Set(certs.map((c) => c.serial)).size, 200, 'no serial issued twice');
});
