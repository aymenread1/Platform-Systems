// T-19 (FR-18, A-03) critical: attempt limits through the API — the 24 h gap (23:59:59 → 429
// with Retry-After 1, 24:00:00 → 201), 3 attempts then 409 for the 4th, an expired never-submitted
// attempt counting as one, a bank admin's reset (audited) giving 3 more, a certified trainee
// refused, and fewer than 20 published questions → 503.
// Decision (SRS FR-18): the gap runs from the end of the latest attempt (its submission, or its
// deadline when it was never submitted); a reset restores the 3 attempts but not the gap.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import {
  FINAL_CERTIFIED,
  FINAL_NO_ATTEMPTS,
  FINAL_UNAVAILABLE,
  FINAL_WAIT,
  finalViewSchema,
} from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as f from './final-helpers.ts';
import * as h from './helpers.ts';
import * as p from './placement-helpers.ts';

const dbs = h.openDbs();
const T0 = Date.parse('2026-12-01T08:00:00.000Z');
const clock: p.Clock = { now: T0 };
let server: FastifyInstance;
let api: f.Api;
let key: Map<string, f.KeyRow>;
let ids: Record<h.UserKey, string>;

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
  ids = await h.seed(dbs);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

/**
 * Test database only: puts the archived final questions back to published. The content guard
 * never allows archived → published, so the owner switches it off inside this one transaction.
 */
async function restoreFinals(): Promise<void> {
  await dbs.owner.begin(async (tx) => {
    await tx`alter table content_versions disable trigger content_versions_guard`;
    await tx`update content_versions set status = 'published'
             where status = 'archived' and item_id in
               (select id from content_items where kind = 'final_q')`;
    await tx`alter table content_versions enable trigger content_versions_guard`;
  });
}

const admin = () => ({ id: ids.admin, bank: h.BANK_A });

test('FR-18 (A-03): 24 h gap from the submission — 23:59:59 → 429 Retry-After 1, 24:00:00 → 201', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  clock.now += 10 * f.MIN;
  await f.takeFinal(api, t, key, 10);
  const submittedAt = clock.now;
  clock.now = submittedAt + f.DAY - 1000;
  const wait = await f.start(api, t);
  assert.equal(wait.res.statusCode, 429);
  assert.equal(wait.res.json().type, FINAL_WAIT);
  assert.equal(wait.res.headers['retry-after'], '1');
  const view = finalViewSchema.parse((await f.call(api, t, 'GET', f.URL_VIEW)).json());
  assert.deepEqual(
    [view.blocked, view.nextStartAt],
    ['wait', new Date(submittedAt + f.DAY).toISOString()],
  );
  clock.now = submittedAt + f.DAY;
  assert.equal((await f.start(api, t)).res.statusCode, 201);
});

test('FR-18 (A-03): three attempts, then the 4th → 409 until a bank admin resets (audited), then 3 more', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  for (let i = 0; i < 3; i++) {
    const { sub } = await f.takeFinal(api, t, key, 20);
    assert.equal(sub.statusCode, 201, `attempt ${i + 1}`);
    clock.now += f.DAY;
  }
  const fourth = await f.start(api, t);
  assert.equal(fourth.res.statusCode, 409);
  assert.equal(fourth.res.json().type, FINAL_NO_ATTEMPTS);
  const before = (await f.call(api, admin(), 'GET', f.urlAdminFinal(t.id))).json();
  assert.deepEqual([before.attemptsUsed, before.attemptsLeft], [3, 0]);

  const reset = await f.call(api, admin(), 'POST', f.urlReset(t.id));
  assert.equal(reset.statusCode, 200);
  assert.deepEqual([reset.json().attemptsUsed, reset.json().attemptsLeft], [0, 3]);
  const audit = await f.auditRows(dbs, 'final.reset');
  assert.deepEqual(
    audit.map((a) => [a.actor_id, a.target, a.tenant_id]),
    [[ids.admin, `user:${t.id}`, h.BANK_A]],
  );
  clock.now += 1000;
  assert.equal((await f.start(api, t)).res.statusCode, 201, 'the 4th attempt after the reset');
  const view = finalViewSchema.parse((await f.call(api, t, 'GET', f.URL_VIEW)).json());
  assert.deepEqual([view.attemptsUsed, view.attemptsLeft], [1, 2]);
});

test('FR-18 (A-03): a reset does not lift the 24 h gap after the latest attempt', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  await f.takeFinal(api, t, key, 20);
  await f.call(api, admin(), 'POST', f.urlReset(t.id));
  clock.now += 1000;
  assert.equal((await f.start(api, t)).res.statusCode, 429);
});

test('FR-18: an attempt never submitted expires at 40:00 + 60 s, counts as an attempt, and has no score', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  const first = await f.start(api, t);
  clock.now += 40 * f.MIN + 61_000;
  let view = finalViewSchema.parse((await f.call(api, t, 'GET', f.URL_VIEW)).json());
  assert.deepEqual(
    [view.open, view.attemptsUsed, view.last, view.blocked],
    [null, 1, null, 'wait'],
  );
  assert.equal(
    view.nextStartAt,
    new Date(T0 + 40 * f.MIN + f.DAY).toISOString(),
    'from its deadline',
  );
  clock.now = T0 + 40 * f.MIN + f.DAY;
  const second = await f.start(api, t);
  assert.equal(second.res.statusCode, 201);
  assert.notEqual(second.attempt?.id, first.attempt?.id);
  view = finalViewSchema.parse((await f.call(api, t, 'GET', f.URL_VIEW)).json());
  assert.equal(view.attemptsUsed, 2);
  const rows = await f.attemptRows(dbs);
  assert.deepEqual(
    rows.map((r) => [r.submitted_at, r.score]),
    [
      [null, null],
      [null, null],
    ],
  );
});

test('FR-19: a certified trainee cannot start again (409 FINAL_CERTIFIED), even after a reset', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  await f.takeFinal(api, t, key, 50);
  clock.now += 2 * f.DAY;
  await f.call(api, admin(), 'POST', f.urlReset(t.id));
  const again = await f.start(api, t);
  assert.equal(again.res.statusCode, 409);
  assert.equal(again.res.json().type, FINAL_CERTIFIED);
  const view = finalViewSchema.parse((await f.call(api, t, 'GET', f.URL_VIEW)).json());
  assert.equal(view.blocked, 'certified');
  assert.match(view.last?.certificate ?? '', /^IC-BE-/);
});

test('FR-19: UNIQUE (user, program) backstop — a second certificate rolls the whole submission back (409)', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  const { attempt } = await f.start(api, t);
  assert.ok(attempt);
  // Bypassing the service (owner write): a certificate appears while the attempt is open.
  await withTenant(
    dbs.owner,
    h.BANK_A,
    (tx) => tx`insert into certificates (tenant_id, user_id, program, verify_token_hash,
                                         holder_name, level, attempt_id)
               values (${h.BANK_A}, ${t.id}, 'banking-english', ${Buffer.alloc(32, 1)}, 'x', 'B1',
                       ${attempt.id})`,
  );
  const res = await f.submit(api, t, attempt.id, f.sheetFor(attempt, key, 50));
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().type, FINAL_CERTIFIED);
  assert.equal((await f.certRows(dbs)).length, 1, 'still one certificate');
  const [row] = await f.attemptRows(dbs);
  assert.equal(row?.submitted_at, null, 'the grading rolled back with it');
  assert.equal((await f.auditRows(dbs, 'final.submit')).length, 0);
});

test('FR-18 (A-03): fewer than 20 published final questions → 503 FINAL_UNAVAILABLE, nothing stored', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  const keep = await dbs.owner`select id from content_items where kind = 'final_q'
                               order by id limit 19`;
  const keepIds = keep.map((r) => String(r.id));
  await dbs.owner`update content_versions set status = 'archived'
                  where status = 'published' and item_id in
                    (select id from content_items where kind = 'final_q')
                    and item_id <> all(${keepIds}::uuid[])`;
  try {
    const res = await f.start(api, t);
    assert.equal(res.res.statusCode, 503);
    assert.equal(res.res.json().type, FINAL_UNAVAILABLE);
    assert.equal((await f.attemptRows(dbs)).length, 0);
  } finally {
    await restoreFinals();
  }
});
