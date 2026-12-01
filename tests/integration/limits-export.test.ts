// T-25 (NFR-04, NFR-05, FR-17, FR-19, ADR-0007) critical: the export limits. One export (or
// certificate PDF) at a time per session (429 + Retry-After 5; the slot is freed when the response
// closes, also after a refusal or an error); a rate per bank for report exports and for certificate
// PDFs; the shared PDF queue capped per bank (503 PDF_BUSY + Retry-After, other banks still
// served); and the PDF row cap: BVA 1,999 / 2,000 / 2,001 rows (422 EXPORT_TOO_LARGE with maxRows
// 2,000, while XLSX keeps its 10,000).
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { EXPORT_TOO_LARGE, PDF_BUSY, PDF_MAX_ROWS } from '@beh/shared';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import { holdExportSlot } from '../../apps/server/src/modules/auth/limits.ts';
import { currentSession, requireRole } from '../../apps/server/src/modules/auth/session.ts';
import { launchChromium } from '../../apps/server/src/pdf/chromium.ts';
import { PdfRenderer } from '../../apps/server/src/pdf/renderer.ts';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';
import * as l from './limits-helpers.ts';
import * as pdf from './pdf-helpers.ts';
import * as r from './reports-helpers.ts';

const dbs = h.openDbs();
const PDF = '/api/v1/reports/export?format=pdf';
const XLSX = '/api/v1/reports/export?format=xlsx';
const CERT = '/api/v1/learn/certificate.pdf';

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

const settle = () => new Promise((res) => setTimeout(res, 30));

test('NFR-05 / FR-17: one export at a time per session — a second → 429 Retry-After 5; the slot is freed when the first answers', async () => {
  const fake = pdf.gatedEngine();
  const s = await l.build(dbs, { pdf: new PdfRenderer(fake.launch, pdf.QUEUE_ONLY) });
  const w = await r.world(dbs, 1);
  const m = await r.manager(dbs, w, w.branches);
  const first = l.call(s, 'GET', PDF, { token: w.adminToken });
  await settle();
  for (const url of [PDF, XLSX]) {
    const again = await l.call(s, 'GET', url, { token: w.adminToken });
    assert.deepEqual([again.statusCode, again.headers['retry-after']], [429, '5'], url);
    assert.equal(again.headers['content-disposition'], undefined);
  }
  const other = l.call(s, 'GET', PDF, { token: m.token });
  await settle();
  assert.equal(fake.state.running, 2, "another session's export runs alongside");
  fake.state.gate.resolve();
  assert.deepEqual([(await first).statusCode, (await other).statusCode], [200, 200]);
  for (let i = 0; i < 2; i++) {
    const next = await l.call(s, 'GET', XLSX, { token: w.adminToken });
    assert.equal(next.statusCode, 200, `sequential export ${i + 1}: the streamed file freed it`);
  }
  const bad = await l.call(s, 'GET', `${XLSX}&sort=nope`, { token: w.adminToken });
  assert.equal(bad.statusCode, 422);
  assert.equal((await l.call(s, 'GET', XLSX, { token: w.adminToken })).statusCode, 200);
  await s.close();
});

test('NFR-05: report exports per bank BVA — 2 pass, the 3rd (any user of the bank) → 429; another bank passes', async () => {
  const s = await l.build(dbs, { rateLimits: { exportTenant: { limit: 2, windowMs: l.MIN } } });
  const w = await r.world(dbs, 1);
  const m = await r.manager(dbs, w, w.branches);
  const wb = await r.world(dbs, 1);
  assert.equal((await l.call(s, 'GET', XLSX, { token: w.adminToken })).statusCode, 200);
  assert.equal((await l.call(s, 'GET', XLSX, { token: m.token })).statusCode, 200);
  const refused = await l.call(s, 'GET', XLSX, { token: m.token });
  assert.deepEqual([refused.statusCode, refused.headers['retry-after']], [429, '60']);
  assert.equal((await l.call(s, 'GET', XLSX, { token: wb.adminToken })).statusCode, 200);
  assert.equal(
    (await l.call(s, 'GET', '/api/v1/reports/summary', { token: m.token })).statusCode,
    200,
    'the report pages themselves are not exports',
  );
  l.limitClock.ms += l.MIN;
  assert.equal((await l.call(s, 'GET', XLSX, { token: m.token })).statusCode, 200, 'next window');
  await s.close();
});

test('NFR-05 / FR-19: certificate PDFs per bank BVA — 1 passes (here 404: no certificate yet), the 2nd → 429; another bank passes', async () => {
  const s = await l.build(dbs, {
    rateLimits: { certificatePdfTenant: { limit: 1, windowMs: l.MIN } },
  });
  const ids = await h.seed(dbs);
  const [t, tB] = [await a.seeded(dbs, ids, 'trainee'), await a.seeded(dbs, ids, 'traineeB')];
  assert.equal((await l.call(s, 'GET', CERT, { token: t })).statusCode, 404);
  const refused = await l.call(s, 'GET', CERT, { token: t });
  assert.deepEqual([refused.statusCode, refused.headers['retry-after']], [429, '60']);
  assert.equal((await l.call(s, 'GET', CERT, { token: tB })).statusCode, 404, 'another bank');
  await s.close();
});

test('NFR-05 / ADR-0004: the PDF queue is capped per bank — the bank over its cap → 503 PDF_BUSY; another bank is still rendered', async () => {
  const fake = pdf.gatedEngine();
  const renderer = new PdfRenderer(fake.launch, { ...pdf.QUEUE_ONLY, perOwner: 1 });
  const s = await l.build(dbs, { pdf: renderer });
  const w = await r.world(dbs, 1);
  const m = await r.manager(dbs, w, w.branches);
  const wb = await r.world(dbs, 1);
  const first = l.call(s, 'GET', PDF, { token: w.adminToken });
  await settle();
  const busy = await l.call(s, 'GET', PDF, { token: m.token });
  assert.deepEqual([busy.statusCode, busy.headers['retry-after']], [503, '5']);
  assert.equal(busy.json().type, PDF_BUSY);
  const otherBank = l.call(s, 'GET', PDF, { token: wb.adminToken });
  await settle();
  assert.equal(fake.state.running, 2, 'the other bank renders');
  fake.state.gate.resolve();
  assert.deepEqual([(await first).statusCode, (await otherBank).statusCode], [200, 200]);
  assert.equal((await l.call(s, 'GET', PDF, { token: m.token })).statusCode, 200, 'cap freed');
  await s.close();
});

test('FR-17 / NFR-04: PDF row cap BVA — 1,999 and 2,000 rows → PDF; 2,001 → 422 EXPORT_TOO_LARGE (maxRows 2,000); XLSX still 200', async () => {
  const fake = pdf.gatedEngine();
  fake.state.gate.resolve();
  const s = await l.build(dbs, { pdf: new PdfRenderer(fake.launch, pdf.QUEUE_ONLY) });
  const w = await r.world(dbs, 1);
  const add = (from: number, to: number) =>
    withTenant(
      dbs.owner,
      w.bank,
      (tx) => tx`
      insert into users (tenant_id, email, full_name, role, branch_id)
      select ${w.bank}, 'cap' || g || '@r.test', 'متدرب ' || g, 'trainee', ${w.branches[0] as string}
      from generate_series(${from}::int, ${to}::int) g`,
    );
  await add(1, PDF_MAX_ROWS - 1);
  for (const n of [PDF_MAX_ROWS - 1, PDF_MAX_ROWS]) {
    const res = await l.call(s, 'GET', PDF, { token: w.adminToken });
    assert.equal(res.statusCode, 200, `${n} rows`);
    assert.equal((fake.state.html.at(-1)?.match(/<tr/g) ?? []).length, n + 1, 'header + rows');
    await add(n + 1, n + 1);
  }
  const over = await l.call(s, 'GET', PDF, { token: w.adminToken });
  assert.equal(over.statusCode, 422, '2,001 rows');
  assert.deepEqual(over.json(), {
    type: EXPORT_TOO_LARGE,
    title: 'Unprocessable Content',
    status: 422,
    maxRows: PDF_MAX_ROWS,
  });
  assert.equal((await l.call(s, 'GET', XLSX, { token: w.adminToken })).statusCode, 200, 'XLSX');
  await s.close();
});

test('NFR-04 / FR-17: a PDF at the 2,000-row cap renders in real Chromium with p95 < 5 s (also with 2 at once)', async () => {
  const s = await l.build(dbs, {
    rateLimits: h.UNLIMITED,
    pdf: new PdfRenderer(() => launchChromium(), pdf.QUEUE_ONLY),
  });
  const w = await r.world(dbs, 1);
  const m = await r.manager(dbs, w, w.branches);
  await withTenant(
    dbs.owner,
    w.bank,
    (tx) => tx`
    insert into users (tenant_id, email, full_name, employee_no, role, branch_id)
    select ${w.bank}, 'p' || g || '@r.test', 'متدربة رقم ' || g, 'E' || g, 'trainee',
           ${w.branches[0] as string}
    from generate_series(1, ${PDF_MAX_ROWS}) g`,
  );
  await l.call(s, 'GET', PDF, { token: w.adminToken }); // browser launch, not part of it
  const ms: number[] = [];
  const timed = async (token: string) => {
    const start = performance.now();
    const res = await l.call(s, 'GET', PDF, { token });
    ms.push(performance.now() - start);
    assert.equal(res.statusCode, 200);
  };
  for (let i = 0; i < 3; i++) await timed(w.adminToken);
  await Promise.all([timed(w.adminToken), timed(m.token)]);
  const p95 = Math.max(...ms);
  console.log(`NFR-04 PDF ${PDF_MAX_ROWS} rows: ${ms.map(Math.round).join(', ')} ms`);
  assert.ok(p95 < 5000, `p95 ${p95}`);
  await s.close();
});

test('NFR-05 / FR-17: one export at a time per USER — a second session of the same user → 429', async () => {
  const fake = pdf.gatedEngine();
  const s = await l.build(dbs, { pdf: new PdfRenderer(fake.launch, pdf.QUEUE_ONLY) });
  const w = await r.world(dbs, 1);
  const second = await a.sessionFor(dbs, w.admin, w.bank);
  const first = l.call(s, 'GET', PDF, { token: w.adminToken });
  await settle();
  const again = await l.call(s, 'GET', XLSX, { token: second });
  assert.deepEqual([again.statusCode, again.headers['retry-after']], [429, '5']);
  fake.state.gate.resolve();
  assert.equal((await first).statusCode, 200);
  assert.equal((await l.call(s, 'GET', XLSX, { token: second })).statusCode, 200, 'freed');
  await s.close();
});

test('NFR-05: the bank export budget counts only exports that start — 422 and slot refusals are free', async () => {
  const fake = pdf.gatedEngine();
  const s = await l.build(dbs, {
    pdf: new PdfRenderer(fake.launch, pdf.QUEUE_ONLY),
    rateLimits: { exportTenant: { limit: 2, windowMs: l.MIN } },
  });
  const w = await r.world(dbs, 1);
  for (let i = 0; i < 3; i++) {
    const bad = await l.call(s, 'GET', `${XLSX}&sort=nope`, { token: w.adminToken });
    assert.equal(bad.statusCode, 422, `invalid query ${i + 1}`);
  }
  const first = l.call(s, 'GET', PDF, { token: w.adminToken });
  await settle();
  for (let i = 0; i < 3; i++) {
    const busy = await l.call(s, 'GET', XLSX, { token: w.adminToken });
    assert.deepEqual([busy.statusCode, busy.headers['retry-after']], [429, '5'], 'slot held');
  }
  fake.state.gate.resolve();
  assert.equal((await first).statusCode, 200, 'export 1 of 2');
  assert.equal((await l.call(s, 'GET', XLSX, { token: w.adminToken })).statusCode, 200, '2 of 2');
  const over = await l.call(s, 'GET', XLSX, { token: w.adminToken });
  assert.deepEqual([over.statusCode, over.headers['retry-after']], [429, '60'], '3rd: budget');
  await s.close();
});

test('NFR-05: budget spent between the guard and the slot (a race) → 429 and the slot is freed; no rule → slot only', async () => {
  const s = await l.build(dbs, { rateLimits: { exportTenant: { limit: 1, windowMs: l.MIN } } });
  const deps = () => s.sessionDeps;
  const raced = {
    preHandler: requireRole('bank_admin'),
    config: { rateLimit: 'exportTenant' as const },
  };
  s.get('/t/raced', raced, async (req, reply) => {
    const session = currentSession(req);
    deps().limits.hit('exportTenant', session.tenantId ?? ''); // another user's export won
    if (!holdExportSlot(req, reply, session)) return reply;
    return { ok: true };
  });
  s.get('/t/plain', { preHandler: requireRole('bank_admin') }, async (req, reply) => {
    if (!holdExportSlot(req, reply, currentSession(req))) return reply;
    return { ok: true };
  });
  const w = await r.world(dbs, 1);
  const res = await l.call(s, 'GET', '/t/raced', { token: w.adminToken });
  assert.deepEqual([res.statusCode, res.headers['retry-after']], [429, '60']);
  const free = deps().limits.exportSlot(w.admin);
  assert.ok(free, 'the slot was released on the refusal');
  free();
  assert.equal((await l.call(s, 'GET', '/t/plain', { token: w.adminToken })).statusCode, 200);
  await s.close();
});
