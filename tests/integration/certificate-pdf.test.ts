// T-21 (FR-19, ADR-0004) critical: GET /learn/certificate.pdf with real Chromium — one A4
// landscape page, the platform fonts embedded, the holder's Arabic name in the title and shaped in
// the text layer, the QR of PUBLIC_BASE_URL + the verify path, escaping of a hostile name; 404
// without a certificate (also across banks), 409 once revoked, 403 for every other role, 401
// without a session, audited download, 503 + Retry-After when the queue is full, p95 < 5 s.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { CERTIFICATE_REVOKED, certificateSchema, PDF_BUSY } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import QRCode from 'qrcode';
import { certificateHtml } from '../../apps/server/src/modules/certificates/pdf.ts';
import { launchChromium } from '../../apps/server/src/pdf/chromium.ts';
import { PdfBusyError, PdfRenderer, PdfTimeoutError } from '../../apps/server/src/pdf/renderer.ts';
import * as f from './final-helpers.ts';
import * as h from './helpers.ts';
import * as pdf from './pdf-helpers.ts';
import type * as p from './placement-helpers.ts';

const URL_PDF = '/api/v1/learn/certificate.pdf';
/** FIX-10: the same file at a path Edge does not take over (the page uses this one). */
const URL_FILE = '/api/v1/learn/certificate/file';
const NAME = 'عبدالرحمن بن محمد الفلاني';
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
  server = await pdf.buildServer(dbs, clock);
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

/** A trainee of `bank` named `name` who passed the final (certificate issued). */
async function certified(a: f.Api, name = NAME, bank = h.BANK_A) {
  const t = await f.trainee(dbs, bank, 7);
  await h.unrestricted(
    dbs,
    ['users'],
    (tx) => tx`update users set full_name = ${name} where id = ${t.id}`,
  );
  await f.takeFinal(a, t, key, 40);
  const res = await f.call(a, t, 'GET', f.URL_CERT);
  assert.equal(res.statusCode, 200);
  return { t, cert: certificateSchema.parse(res.json()) };
}

test('FR-19: the certificate PDF — one A4 landscape page, embedded fonts, the Arabic name shaped', async () => {
  const { t, cert } = await certified(api);
  const res = await f.call(api, t, 'GET', URL_PDF);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'application/pdf');
  assert.equal(
    res.headers['content-disposition'],
    `attachment; filename="certificate-${cert.serial}.pdf"`,
  );
  assert.equal(res.headers['cache-control'], 'no-store');
  const file = res.rawPayload;
  assert.equal(file.subarray(0, 5).toString(), '%PDF-');
  const info = pdf.pdfInfo(file);
  assert.equal(info.pages, 1);
  assert.ok(
    Math.abs(info.size[0] - 841.92) < 1 && Math.abs(info.size[1] - 595.92) < 1,
    'A4 landscape',
  );
  assert.ok(
    info.fonts.some((x) => x.startsWith('IBMPlexSansArabic')),
    info.fonts.join(),
  );
  assert.ok(
    info.fonts.some((x) => x.startsWith('Montserrat')),
    info.fonts.join(),
  );
  assert.equal(info.title, `شهادة ${NAME} ${cert.serial}`, 'the name, in logical order');
  // Shaping: the glyphs drawn are Arabic presentation forms (contextual shapes), and between them
  // they spell every letter of the name.
  const shaped = [...info.glyphText].filter((g) => /[ﭐ-﷿ﹰ-﻿]/u.test(g));
  assert.ok(shaped.length >= 10, `shaped glyphs: ${shaped.length}`);
  const have = pdf.letters(info.glyphText);
  for (const ch of NAME.replace(/\s/g, ''))
    assert.ok(have.has(ch), `letter ${ch} in the text layer`);
  for (const ch of cert.serial) assert.ok(have.has(ch), `serial ${ch}`);
});

test('FR-19: the page shows the QR of PUBLIC_BASE_URL + verify path, and escapes a hostile name', async () => {
  const fake = pdf.gatedEngine();
  fake.state.gate.resolve();
  const app = await pdf.buildServer(dbs, clock, new PdfRenderer(fake.launch, pdf.QUEUE_ONLY));
  const a = { ...api, server: app };
  const hostile = '<img src=x onerror=alert(1)> "سارة" & \'نورة\'';
  const { t, cert } = await certified(a, hostile);
  const res = await f.call(a, t, 'GET', URL_PDF);
  assert.equal(res.statusCode, 200);
  const html = fake.state.html[0] as string;
  const url = `https://hub.example.sa${cert.verifyPath}`;
  const qr = await QRCode.toString(url, {
    type: 'svg',
    errorCorrectionLevel: 'M',
    margin: 0,
    color: { dark: '#414042', light: '#ffffff' },
  });
  assert.ok(html.includes(qr), 'the QR encodes the public verify URL');
  assert.ok(html.includes(url));
  assert.ok(
    html.includes('&lt;img src=x onerror=alert(1)&gt; &quot;سارة&quot; &amp; &#39;نورة&#39;'),
  );
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!/<script/i.test(html));
  await app.close();
});

test('FR-19: no certificate → 404 (also when another bank has one); revoked → 409', async () => {
  const other = await f.trainee(dbs, h.BANK_B, 7);
  assert.equal((await f.call(api, other, 'GET', URL_PDF)).statusCode, 404);
  const { t, cert } = await certified(api);
  assert.equal((await f.call(api, other, 'GET', URL_PDF)).statusCode, 404, 'bank A’s certificate');
  const admin = { id: ids.admin, bank: h.BANK_A };
  const [row] = await f.certRows(dbs);
  const rev = await f.call(api, admin, 'POST', f.urlRevoke(String(row?.id)), { reason: 'خطأ' });
  assert.equal(rev.statusCode, 200);
  const res = await f.call(api, t, 'GET', URL_PDF);
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().type, CERTIFICATE_REVOKED);
  assert.ok(cert.serial);
});

test('FR-19: roles — manager, bank_admin, platform_admin → 403; no session → 401 (both paths)', async () => {
  for (const url of [URL_PDF, URL_FILE]) {
    for (const k of ['manager', 'admin', 'platform'] as const) {
      const res = await f.call(api, { id: ids[k], bank: h.USERS[k].bank }, 'GET', url);
      assert.equal(res.statusCode, 403, `${k} ${url}`);
    }
    assert.equal((await f.call(api, null, 'GET', url)).statusCode, 401, url);
  }
});

test('FR-19 (FIX-10): /learn/certificate/file — the same PDF; another bank’s trainee → 404; revoked → 409', async () => {
  const other = await f.trainee(dbs, h.BANK_B, 7);
  const { t } = await certified(api);
  assert.equal((await f.call(api, other, 'GET', URL_FILE)).statusCode, 404, 'bank A’s certificate');
  const res = await f.call(api, t, 'GET', URL_FILE);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'application/pdf');
  assert.match(String(res.headers['content-disposition']), /^attachment; filename="certificate-/);
  assert.equal(res.rawPayload.subarray(0, 5).toString(), '%PDF-');
  const admin = { id: ids.admin, bank: h.BANK_A };
  const [row] = await f.certRows(dbs);
  await f.call(api, admin, 'POST', f.urlRevoke(String(row?.id)), { reason: 'خطأ' });
  assert.equal((await f.call(api, t, 'GET', URL_FILE)).json().type, CERTIFICATE_REVOKED);
});

test('FR-19 / FR-22: a download is audited (certificate id and serial, no name)', async () => {
  const { t, cert } = await certified(api);
  await h.clearAudit(dbs);
  assert.equal((await f.call(api, t, 'GET', URL_PDF)).statusCode, 200);
  const rows = await f.auditRows(dbs, 'certificate.download');
  const [c] = await f.certRows(dbs);
  assert.deepEqual(
    rows.map((r) => [r.actor_id, r.action, r.target, r.meta]),
    [[t.id, 'certificate.download', `certificate:${c?.id}`, { serial: cert.serial }]],
  );
  assert.ok(!JSON.stringify(rows).includes(NAME));
});

test('FR-19/NFR-06 (ADR-0004): queue full → 503 PDF_BUSY with Retry-After; ≤ 2 render; nothing audited for refusals', async () => {
  const fake = pdf.gatedEngine();
  const renderer = new PdfRenderer(fake.launch, pdf.QUEUE_ONLY);
  const app = await pdf.buildServer(dbs, clock, renderer);
  const a = { ...api, server: app };
  const { t } = await certified(a);
  await h.clearAudit(dbs);
  const pending = Array.from({ length: 25 }, () => f.call(a, t, 'GET', URL_PDF));
  const refused: Array<Awaited<(typeof pending)[number]>> = [];
  for (const r of pending) void r.then((res) => res.statusCode === 503 && refused.push(res));
  while (refused.length < 3) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(renderer.stats().active, 2);
  assert.deepEqual(renderer.stats().queued, 20);
  fake.state.gate.resolve();
  const all = await Promise.all(pending);
  assert.deepEqual(
    [
      all.filter((x) => x.statusCode === 200).length,
      all.filter((x) => x.statusCode === 503).length,
    ],
    [22, 3],
  );
  for (const r of refused) {
    assert.equal(r.headers['retry-after'], '5');
    assert.equal(r.json().type, PDF_BUSY);
    assert.equal(r.headers['content-disposition'], undefined, 'no attachment on a refusal');
  }
  assert.equal(fake.state.peak, 2);
  assert.equal((await f.auditRows(dbs, 'certificate.download')).length, 22);
  await app.close();
});

test('NFR-04: certificate PDF p95 < 5 s (20 sequential downloads, real Chromium)', async () => {
  const { t } = await certified(api);
  await f.call(api, t, 'GET', URL_PDF); // the browser launch is not part of a download
  const ms: number[] = [];
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    const res = await f.call(api, t, 'GET', URL_PDF);
    ms.push(performance.now() - start);
    assert.equal(res.statusCode, 200);
  }
  ms.sort((x, y) => x - y);
  const p95 = ms[Math.ceil(ms.length * 0.95) - 1] as number;
  console.log(`certificate PDF: p50 ${Math.round(ms[9] as number)} ms, p95 ${Math.round(p95)} ms`);
  assert.ok(p95 < 5000, `p95 ${p95}`);
});

const DOC = {
  holderName: NAME,
  programAr: 'الإنجليزية المصرفية لموظفي الصفوف الأمامية',
  programEn: 'Banking English for Front-Line Staff',
  level: 'B2',
  serial: 'IC-BE-2026-000042',
  issuedAt: new Date('2026-11-30T09:00:00Z'),
  verifyUrl: 'https://hub.example.sa/verify/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde',
};

test('FR-19/NFR-05 (ADR-0004): stress — 25 parallel real renders: never more than 2 pages, 22 PDFs, 3 refused', async () => {
  const renderer = new PdfRenderer(() => launchChromium(), pdf.QUEUE_ONLY);
  const html = await certificateHtml(DOC);
  const out = await Promise.allSettled(
    Array.from({ length: 25 }, () =>
      renderer.render({ html, landscape: true, pageNumbers: false }),
    ),
  );
  const ok = out.filter((x) => x.status === 'fulfilled');
  const refused = out.filter((x) => x.status === 'rejected');
  assert.deepEqual([ok.length, refused.length], [22, 3]);
  for (const x of ok) assert.equal(x.value.subarray(0, 5).toString(), '%PDF-');
  for (const x of refused) assert.ok(x.reason instanceof PdfBusyError);
  assert.equal(renderer.stats().peak, 2);
  assert.equal(renderer.stats().launches, 1, 'one persistent browser');
  await renderer.close();
});

test('FR-19/NFR-05 (ADR-0004): a wrong PDF_CHROMIUM_PATH fails that render (503), the app keeps running', async () => {
  const r = new PdfRenderer(() => launchChromium('/nonexistent/chromium'));
  await assert.rejects(r.render({ html: '<p>x</p>', landscape: true, pageNumbers: false }));
  assert.equal(r.stats().active, 0);
  await r.close();
});

test('FR-19/NFR-04 (ADR-0004): real Chromium — a deadline that closes the page, then a crash notice', async () => {
  const engine = await launchChromium();
  const slow = new PdfRenderer(async () => engine, {
    pages: 1,
    queue: 0,
    timeoutMs: 1,
    retryAfterS: 5,
  });
  const big = `<p>${'سطر '.repeat(200_000)}</p>`;
  await assert.rejects(
    slow.render({ html: big, landscape: false, pageNumbers: true }),
    PdfTimeoutError,
  );
  // The page was closed; the same browser still prints.
  const file = await engine.render(
    { html: await certificateHtml(DOC), landscape: true, pageNumbers: false },
    new AbortController().signal,
  );
  assert.equal(pdf.pdfInfo(file).pages, 1);
  const gone = pdf.deferred<void>();
  engine.onDisconnect(() => gone.resolve());
  await engine.close();
  await gone.promise; // the renderer learns of a dead browser this way and relaunches
});
