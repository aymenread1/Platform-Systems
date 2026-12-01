// FIX-03 / CLAUDE.md rule 7 (FR-03, FR-05, FR-18, FR-19; D-06): API-level cross-bank negative tests
// for the endpoints that had only the RLS policy pinned: GET /learn/certificate (JSON),
// GET /learn/final, POST /learn/final/start, and the list GET /admin/branches. Two banks with
// distinct data; a user of bank A must never see, reuse or reach bank B's rows, and the other way
// round; plus each endpoint's permission refusal (403 other roles, 401 none).
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { certificateSchema, finalViewSchema } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as f from './final-helpers.ts';
import * as h from './helpers.ts';
import * as p from './placement-helpers.ts';

const dbs = h.openDbs();
const clock: p.Clock = { now: Date.parse('2026-12-01T08:00:00.000Z') };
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
  clock.now = Date.parse('2026-12-01T08:00:00.000Z');
  await h.reset(dbs);
  ids = await h.seed(dbs);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const as = (k: h.UserKey) => ({ id: ids[k], bank: h.USERS[k].bank });

test("FR-19 / rule 7: GET /learn/certificate — bank B's certificate is never returned to bank A (404 before A's own, then A's own only)", async () => {
  const b = await f.trainee(dbs, h.BANK_B, 7);
  await f.takeFinal(api, b, key, 50);
  const bCert = certificateSchema.parse((await f.call(api, b, 'GET', f.URL_CERT)).json());
  const a = await f.trainee(dbs, h.BANK_A, 7);
  const none = await f.call(api, a, 'GET', f.URL_CERT);
  assert.equal(none.statusCode, 404, 'bank A trainee without a certificate');
  assert.equal(none.body.includes(bCert.serial), false);
  await f.takeFinal(api, a, key, 40);
  const aCert = certificateSchema.parse((await f.call(api, a, 'GET', f.URL_CERT)).json());
  assert.notEqual(aCert.serial, bCert.serial);
  assert.notEqual(aCert.verifyPath, bCert.verifyPath);
  const again = certificateSchema.parse((await f.call(api, b, 'GET', f.URL_CERT)).json());
  assert.deepEqual(again, bCert, 'bank B still sees its own, unchanged');
});

test("FR-18 / rule 7: GET /learn/final — bank B's attempts, open attempt and result never show in bank A's view", async () => {
  const b = await f.trainee(dbs, h.BANK_B, 7);
  const { attempt: bDone } = await f.takeFinal(api, b, key, 20);
  clock.now += f.DAY + f.MIN;
  const { attempt: bOpen } = await f.start(api, b);
  assert.ok(bOpen);
  const a = await f.trainee(dbs, h.BANK_A, 7);
  const res = await f.call(api, a, 'GET', f.URL_VIEW);
  assert.equal(res.statusCode, 200);
  const v = finalViewSchema.parse(res.json());
  assert.deepEqual([v.attemptsUsed, v.open, v.last, v.blocked], [0, null, null, null]);
  for (const s of [bDone.id, bOpen.id, b.id]) assert.equal(res.body.includes(s), false, s);
  const theirs = finalViewSchema.parse((await f.call(api, b, 'GET', f.URL_VIEW)).json());
  assert.deepEqual([theirs.attemptsUsed, theirs.open?.id], [2, bOpen.id]);
});

test("FR-18 / rule 7: POST /learn/final/start — bank A gets an attempt of its own, never bank B's open one; B's is unchanged", async () => {
  const b = await f.trainee(dbs, h.BANK_B, 7);
  const { attempt: bOpen } = await f.start(api, b);
  const a = await f.trainee(dbs, h.BANK_A, 7);
  const { res, attempt } = await f.start(api, a);
  assert.equal(res.statusCode, 201, 'a new attempt, not a replay of another bank’s');
  assert.notEqual(attempt?.id, bOpen?.id);
  const rows = await f.attemptRows(dbs);
  assert.deepEqual(
    rows.map((r) => [r.id, r.tenant_id, r.user_id]).sort(),
    [
      [attempt?.id, h.BANK_A, a.id],
      [bOpen?.id, h.BANK_B, b.id],
    ].sort(),
  );
  const replay = await f.start(api, b);
  assert.deepEqual([replay.res.statusCode, replay.attempt?.id], [200, bOpen?.id]);
});

test('FR-18 / FR-19 / rule 7: the three trainee endpoints refuse other roles (403) and no session (401)', async () => {
  for (const [method, url] of [
    ['GET', f.URL_CERT],
    ['GET', f.URL_VIEW],
    ['POST', f.URL_START],
  ] as const) {
    for (const k of ['manager', 'admin', 'adminB', 'platform'] as const) {
      assert.equal((await f.call(api, as(k), method, url)).statusCode, 403, `${k} ${url}`);
    }
    assert.equal((await f.call(api, null, method, url)).statusCode, 401, url);
  }
});

test("FR-05 / rule 7: GET /admin/branches — each bank admin lists only its own bank's branches", async () => {
  for (const [bank, names] of [
    [h.BANK_A, ['فرع أ-1', 'فرع أ-2']],
    [h.BANK_B, ['فرع ب-1', 'فرع ب-2', 'فرع ب-3']],
  ] as const) {
    await withTenant(dbs.owner, bank, async (tx) => {
      for (const n of names)
        await tx`insert into branches (tenant_id, name) values (${bank}, ${n})`;
    });
  }
  const names = async (k: h.UserKey) => {
    const res = await f.call(api, as(k), 'GET', '/api/v1/admin/branches');
    assert.equal(res.statusCode, 200, k);
    return (res.json().items as Array<{ name: string }>).map((x) => x.name).sort();
  };
  assert.deepEqual(await names('admin'), ['الفرع', 'فرع أ-1', 'فرع أ-2'].sort());
  assert.deepEqual(await names('adminB'), ['الفرع', 'فرع ب-1', 'فرع ب-2', 'فرع ب-3'].sort());
  for (const k of ['trainee', 'manager', 'platform'] as const) {
    const res = await f.call(api, as(k), 'GET', '/api/v1/admin/branches');
    assert.equal(res.statusCode, 403, k);
  }
  assert.equal((await f.call(api, null, 'GET', '/api/v1/admin/branches')).statusCode, 401);
});
