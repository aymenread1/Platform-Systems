// FIX-03 / FR-18 (critical, D-05): SQL-injection payloads on every input the final-assessment
// endpoints read — the attempt id (path), each answer's questionId and answerIndex (body), the
// query string and body of GET /learn/final and POST /learn/final/start, and the bank_admin side
// (user id and certificate id in the path, and the revoke reason, the one free-text field).
// Each payload must give a 4xx (never 500), be taken as data (ids → 404, sheet → 422, reason →
// stored literally), change nothing it should not, and never return another bank's data: bank B
// holds a submitted attempt and a certificate whose ids and serial must not appear in any answer.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import * as f from './final-helpers.ts';
import * as h from './helpers.ts';
import * as p from './placement-helpers.ts';

const dbs = h.openDbs();
const clock: p.Clock = { now: Date.parse('2026-12-01T08:00:00.000Z') };
let server: FastifyInstance;
let api: f.Api;
let key: Map<string, f.KeyRow>;
let ids: Record<h.UserKey, string>;
/** Bank B's secrets: none of these may appear in an answer to bank A. */
let secrets: string[] = [];

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  await h.reset(dbs);
  key = await f.answerKey(dbs);
  server = await p.buildServer(dbs, clock);
  api = { server, dbs, clock };
  ids = await h.seed(dbs);
  const b = await f.trainee(dbs, h.BANK_B, 7);
  const { attempt } = await f.takeFinal(api, b, key, 50);
  const [cert] = await f.certRows(dbs);
  secrets = [attempt.id, String(cert?.id), String(cert?.serial), b.id];
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const PAYLOADS = [
  "' or 1=1 --",
  "'; drop table final_attempts; --",
  '" or ""="',
  "00000000-0000-4000-8000-000000000000' or '1'='1",
  '1; select pg_sleep(2) --',
  "' union select id, user_id from certificates --",
  '%',
  '\\',
  '$1',
  ')::text; --',
];
const enc = encodeURIComponent;
const admin = () => ({ id: ids.admin, bank: h.BANK_A });

function clean(res: { statusCode: number; body: string }, label: string) {
  assert.ok(res.statusCode < 500, `${label}: ${res.statusCode}`);
  for (const s of secrets) assert.equal(res.body.includes(s), false, `${label}: leaks ${s}`);
}

const snapshot = async () => JSON.stringify([await f.attemptRows(dbs), await f.certRows(dbs)]);

test('FR-18: injection — attempt id, questionId and answerIndex payloads → 404 / 422 as data, the open attempt and bank B untouched', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  const { attempt } = await f.start(api, t);
  assert.ok(attempt);
  const before = await snapshot();
  const q = attempt.questions[0]?.id as string;
  for (const s of PAYLOADS) {
    const byId = await f.submit(api, t, enc(s), { answers: [] });
    clean(byId, `attemptId ${s}`);
    assert.equal(byId.statusCode, 404, `attemptId ${s}`);
    for (const answers of [
      [{ questionId: s, answerIndex: 0 }],
      [{ questionId: q, answerIndex: s }],
      [{ questionId: q, answerIndex: 0, [s]: 1 }],
    ]) {
      const res = await f.submit(api, t, attempt.id, { answers });
      clean(res, `answers ${JSON.stringify(answers)}`);
      assert.equal(res.statusCode, 422, JSON.stringify(answers));
    }
    const sheet = await f.submit(api, t, attempt.id, { answers: [], [s]: s });
    clean(sheet, `extra key ${s}`);
    assert.equal(sheet.statusCode, 422);
  }
  assert.equal(await snapshot(), before, 'no attempt or certificate changed');
});

test('FR-18: injection — GET /learn/final and POST /learn/final/start with payloads in the query and body answer the caller only', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  const first = await f.start(api, t);
  assert.equal(first.res.statusCode, 201);
  for (const s of PAYLOADS) {
    const view = await f.call(api, t, 'GET', `${f.URL_VIEW}?user=${enc(s)}&${enc(s)}=1`);
    clean(view, `view ${s}`);
    assert.equal(view.statusCode, 200);
    assert.deepEqual([view.json().attemptsUsed, view.json().open?.id], [1, first.attempt?.id], s);
    const again = await f.call(api, t, 'POST', `${f.URL_START}?id=${enc(s)}`, {
      userId: s,
      tenantId: s,
    });
    clean(again, `start ${s}`);
    assert.deepEqual([again.statusCode, again.json().id], [200, first.attempt?.id], `start ${s}`);
  }
  const mine = (await f.attemptRows(dbs)).filter((r) => r.user_id === t.id);
  assert.equal(mine.length, 1, 'still one attempt for this trainee');
});

test('FR-18: injection — admin user id, certificate id → 404; a hostile revoke reason is stored literally and touches only that certificate', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  await f.takeFinal(api, t, key, 50);
  const before = await snapshot();
  for (const s of PAYLOADS) {
    for (const [method, url, body] of [
      ['GET', f.urlAdminFinal(enc(s)), undefined],
      ['POST', f.urlReset(enc(s)), undefined],
      ['POST', f.urlRevoke(enc(s)), { reason: 'x' }],
    ] as const) {
      const res = await f.call(api, admin(), method, url, body);
      clean(res, `${url}`);
      assert.equal(res.statusCode, 404, url);
    }
  }
  assert.equal(await snapshot(), before, 'nothing changed by a hostile id');
  const own = (await f.certRows(dbs)).find((c) => c.user_id === t.id);
  const attempts = await h.countRows(dbs, 'final_attempts');
  const reason = PAYLOADS.join(' | ');
  const res = await f.call(api, admin(), 'POST', f.urlRevoke(String(own?.id)), { reason });
  clean(res, 'revoke');
  assert.equal(res.statusCode, 200);
  const certs = await f.certRows(dbs);
  const [mineAfter, theirs] = [
    certs.find((c) => c.user_id === t.id),
    certs.find((c) => c.tenant_id === h.BANK_B),
  ];
  assert.equal(mineAfter?.revoke_reason, reason, 'stored as typed');
  assert.deepEqual([theirs?.revoked_at, theirs?.revoke_reason], [null, null], 'bank B untouched');
  assert.equal(await h.countRows(dbs, 'final_attempts'), attempts, 'tables intact');
});
