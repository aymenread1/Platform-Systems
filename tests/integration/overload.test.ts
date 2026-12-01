// T-25 (NFR-06, ADR-0007) critical: load shedding over HTTP. In flight at the limit → the next
// request 503 + Retry-After (health still answers); pool wait over the limit → shed for the
// cool-down, then admitted again (on the test clock and in real time); a statement cancelled by
// statement_timeout → 503 + Retry-After (it rolled back). Stress: 80 quiz submissions at once
// against a limit of 8 in flight — every answer is 201 or 503; each 503 is retried with the same
// idemKey and gets 201 (never 200: so no 503 ever followed a commit); the table then holds exactly
// one attempt per submission: nothing lost, nothing doubled.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import postgres from 'postgres';
import { buildApp } from '../../apps/server/src/app.ts';
import { PdfRenderer } from '../../apps/server/src/pdf/renderer.ts';
import * as h from './helpers.ts';
import * as l from './limits-helpers.ts';
import * as pdf from './pdf-helpers.ts';
import * as p from './placement-helpers.ts';
import * as r from './reports-helpers.ts';
import * as u from './units-helpers.ts';

const dbs = h.openDbs();

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
});
beforeEach(async () => {
  await h.reset(dbs);
  l.limitClock.ms += 10 * l.MIN;
});
after(async () => {
  await h.reset(dbs);
  await dbs.db.end();
  await dbs.owner.end();
});

const HEALTH = '/api/v1/health';
const settle = () => new Promise((res) => setTimeout(res, 30));

test('NFR-06: in flight BVA — 2 held, the 3rd → 503 Retry-After 5; health answers; recovered once they finish', async () => {
  const fake = pdf.gatedEngine();
  const s = await l.build(dbs, {
    pdf: new PdfRenderer(fake.launch, pdf.QUEUE_ONLY),
    overload: { maxInFlight: 2 },
  });
  const w = await r.world(dbs, 1);
  const m = await r.manager(dbs, w, w.branches);
  const held = [w.adminToken, m.token].map((token) =>
    l.call(s, 'GET', '/api/v1/reports/export?format=pdf', { token }),
  );
  await settle();
  const shed = await l.call(s, 'GET', '/api/v1/me', { token: m.token });
  assert.deepEqual([shed.statusCode, shed.headers['retry-after']], [503, '5']);
  assert.equal(shed.json().type, 'about:blank');
  assert.equal((await l.call(s, 'GET', '/api/v1/me')).statusCode, 503, 'even without a session');
  assert.equal((await l.call(s, 'GET', HEALTH)).statusCode, 200, 'health is never shed');
  assert.equal(s.overload.stats().inFlight, 2);
  fake.state.gate.resolve();
  assert.deepEqual(
    (await Promise.all(held)).map((x) => x.statusCode),
    [200, 200],
  );
  await settle();
  assert.equal(s.overload.stats().inFlight, 0, 'every admitted request was released');
  assert.equal((await l.call(s, 'GET', '/api/v1/me', { token: m.token })).statusCode, 200);
  await s.close();
});

test('NFR-06: pool wait over the limit → shed for the cool-down (test clock), then admitted again', async () => {
  const s = await l.build(dbs, { overload: { maxPoolWaitMs: -1, coolDownMs: 1000 } });
  const w = await r.world(dbs, 1);
  const summary = () => l.call(s, 'GET', '/api/v1/reports/summary', { token: w.adminToken });
  assert.equal((await summary()).statusCode, 200, 'this one waited (any wait > -1 ms)');
  const shed = await summary();
  assert.deepEqual([shed.statusCode, shed.headers['retry-after']], [503, '5']);
  l.limitClock.ms += 999;
  assert.equal((await summary()).statusCode, 503, 'last ms of the cool-down');
  assert.equal((await l.call(s, 'GET', HEALTH)).statusCode, 200);
  l.limitClock.ms += 1;
  assert.equal((await summary()).statusCode, 200, 'recovered');
  await s.close();
});

test('NFR-06: recovery in real time — saturated, then admitted again within the cool-down (≤ 60 s)', async () => {
  // No limitClock: the guard runs on real time.
  const fresh = await buildApp({
    sql: dbs.db,
    overload: { maxPoolWaitMs: 50, coolDownMs: 300 },
  });
  fresh.overload.poolWait(51);
  const start = Date.now();
  assert.equal((await fresh.inject({ url: '/api/v1/none' })).statusCode, 503);
  let status = 503;
  while (status === 503 && Date.now() - start < 60_000) {
    await new Promise((res) => setTimeout(res, 50));
    status = (await fresh.inject({ url: '/api/v1/none' })).statusCode;
  }
  assert.equal(status, 404, 'admitted again (an unknown path: 404)');
  assert.ok(Date.now() - start < 1000, `recovered in ${Date.now() - start} ms`);
  await fresh.close();
});

test('NFR-06: a statement cancelled by statement_timeout (57014) → 503 Retry-After 1, not 500', async () => {
  const slow = postgres(h.appUrl, { max: 2, connection: { statement_timeout: 1 } });
  const s = await l.build(dbs, {}, slow);
  const w = await r.world(dbs, 1);
  let seen = 0;
  for (let i = 0; i < 20 && seen === 0; i++) {
    const res = await l.call(s, 'GET', '/api/v1/reports/summary', { token: w.adminToken });
    if (res.statusCode === 503) {
      assert.equal(res.headers['retry-after'], '1');
      seen += 1;
    } else assert.equal(res.statusCode, 200);
  }
  assert.equal(seen, 1, 'a 1 ms statement timeout cancels a report query');
  await s.close();
  await slow.end();
});

test('NFR-06 stress: 80 quiz submissions at once, 8 in flight — 201 or 503 only; retries never find a commit; one row each', async () => {
  await h.seed(dbs);
  const s = await l.build(dbs, { rateLimits: h.UNLIMITED, overload: { maxInFlight: 8 } });
  const unit = (await u.unitKeys(dbs))[0] as u.UnitKey;
  const trainees = await p.addTrainees(dbs, h.BANK_A, 20);
  const tokens = await Promise.all(
    trainees.map((id) =>
      h.insertSession(dbs, { id, bank: h.BANK_A }, Date.parse('2026-12-01T08:00:00Z')),
    ),
  );
  const jobs = Array.from({ length: 80 }, (_, i) => ({
    token: tokens[i % 20] as string,
    body: u.body(u.sheet(unit, i % 4), randomUUID()),
  }));
  const send = (j: (typeof jobs)[number]) =>
    l.call(s, 'POST', u.urlSubmit(unit.id), {
      token: j.token,
      body: j.body,
      ip: `10.0.0.${jobs.indexOf(j) % 20}`,
    });
  let pending = jobs;
  let shed = 0;
  for (let round = 0; pending.length > 0 && round < 50; round++) {
    const res = await Promise.all(pending.map(send));
    for (const x of res) {
      assert.ok([201, 503].includes(x.statusCode), `status ${x.statusCode}`);
      if (x.statusCode === 503) assert.equal(x.headers['retry-after'], '5');
    }
    shed += res.filter((x) => x.statusCode === 503).length;
    pending = pending.filter((_, i) => res[i]?.statusCode === 503);
  }
  assert.equal(pending.length, 0, 'every submission eventually stored');
  assert.ok(shed > 0, 'the guard did shed load');
  const rows = await u.attemptRows(dbs);
  assert.equal(rows.length, 80, 'one row per submission');
  assert.deepEqual(
    new Set(rows.map((x) => String(x.idem_key))),
    new Set(jobs.map((j) => j.body.idemKey)),
  );
  await s.close();
});
