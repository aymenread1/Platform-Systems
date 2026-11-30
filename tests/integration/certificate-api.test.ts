// T-20 (FR-19, FR-20) critical: the holder's certificate, the public verify page (valid, then
// revoked; unknown and malformed tokens the same 404; nothing private shown; CSP; no cache), the
// revocation (reason 1–500, once, audited), the per-IP limit (30 pass, the 31st → 429), and
// unknown vs known token latency.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { CERTIFICATE_REVOKED, certificateSchema } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { CSP } from '../../apps/server/src/security.ts';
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

const admin = () => ({ id: ids.admin, bank: h.BANK_A });
let ipSeq = 0;
/** A client address of its own per test step, so the per-IP limit is not shared. */
const ip = () => `198.51.100.${++ipSeq % 250}`;

async function certified() {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  await f.takeFinal(api, t, key, 40);
  const res = await f.call(api, t, 'GET', f.URL_CERT);
  assert.equal(res.statusCode, 200);
  return { t, cert: certificateSchema.parse(res.json()) };
}

test('FR-19: GET /learn/certificate — 404 before, then serial, level, date and a working verify path', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  assert.equal((await f.call(api, t, 'GET', f.URL_CERT)).statusCode, 404);
  const { cert } = await certified();
  assert.match(cert.serial, /^IC-BE-2026-[0-9]{6}$/);
  assert.deepEqual([cert.level, cert.revoked, cert.holderName], ['B2', false, 'متدرب']);
  const [row] = await f.certRows(dbs);
  assert.equal(cert.issuedAt, row?.issued_at.toISOString());
  const token = cert.verifyPath.slice('/verify/'.length);
  assert.deepEqual(row?.verify_token_hash, h.sha256(token), 'only the hash is stored');
  assert.equal(JSON.stringify(await f.certRows(dbs)).includes(token), false);
});

test('FR-20: the verify page — valid, Arabic RTL, name/programme/serial/date only, no-store, CSP', async () => {
  const { cert } = await certified();
  const res = await f.verify(api, cert.verifyPath, ip());
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers['content-type']), /^text\/html; charset=utf-8/);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['content-security-policy'], CSP);
  assert.match(res.body, /<html lang="ar" dir="rtl">/);
  assert.ok(res.body.includes('الشهادة صالحة'));
  assert.ok(res.body.includes(cert.serial));
  assert.ok(res.body.includes('متدرب'));
  // Nothing private: no e-mail, no bank, no level or score.
  // (the seeded bank names are the generic «بنك» / «Bank», so the slug and id stand for the bank)
  for (const secret of [
    '@bank-a.sa',
    '@bank.test',
    'bank-a',
    h.BANK_A,
    'B2',
    '%',
    'score',
    'درجة',
  ]) {
    assert.equal(res.body.includes(secret), false, `leaks ${secret}`);
  }
  assert.ok(!/<script/i.test(res.body));
  const css = await f.verify(api, '/verify.css', ip());
  assert.equal(css.statusCode, 200);
  assert.match(String(css.headers['content-type']), /^text\/css/);
});

test('FR-19/FR-20: revoke with a reason → 200, audited; the page then shows «ملغاة»; again → 409', async () => {
  const { t, cert } = await certified();
  const [row] = await f.certRows(dbs);
  const id = String(row?.id);
  for (const reason of ['', '   ', 'x'.repeat(501)]) {
    const bad = await f.call(api, admin(), 'POST', f.urlRevoke(id), { reason });
    assert.equal(bad.statusCode, 422, `${reason.length}`);
  }
  assert.equal((await f.call(api, admin(), 'POST', f.urlRevoke(id), {})).statusCode, 422);
  const ok = await f.call(api, admin(), 'POST', f.urlRevoke(id), { reason: ' غش في الاختبار ' });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json(), { id, serial: cert.serial, revoked: true });
  const [after] = await f.certRows(dbs);
  assert.equal(after?.revoke_reason, 'غش في الاختبار');
  const page = await f.verify(api, cert.verifyPath, ip());
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes('الشهادة ملغاة'));
  assert.equal(page.body.includes('غش'), false, 'the reason is not public');
  const again = await f.call(api, admin(), 'POST', f.urlRevoke(id), { reason: 'x' });
  assert.equal(again.statusCode, 409);
  assert.equal(again.json().type, CERTIFICATE_REVOKED);
  const audit = await f.auditRows(dbs, 'certificate.revoke');
  assert.deepEqual(
    audit.map((a) => [a.actor_id, a.target, a.meta]),
    [[ids.admin, `certificate:${id}`, { serial: cert.serial }]],
  );
  const holder = certificateSchema.parse((await f.call(api, t, 'GET', f.URL_CERT)).json());
  assert.equal(holder.revoked, true);
  const view = (await f.call(api, admin(), 'GET', f.urlAdminFinal(t.id))).json();
  assert.equal(view.certificate.revokeReason, 'غش في الاختبار');
});

test('FR-20: unknown, malformed, over-long and nested tokens → the same 404 page (never the app)', async () => {
  const { cert } = await certified();
  const known = await f.verify(api, cert.verifyPath, ip());
  const pages = new Set<string>();
  for (const path of [
    `/verify/${'A'.repeat(43)}`,
    '/verify/short',
    `/verify/${'x'.repeat(5000)}`,
    `/verify/${cert.verifyPath.slice(8)}/x`,
    '/verify/%3Cscript%3E',
    "/verify/' or 1=1 --",
    '/verify/',
  ]) {
    const res = await f.verify(api, encodeURI(path), ip());
    assert.equal(res.statusCode, 404, path.slice(0, 40));
    assert.match(String(res.headers['content-type']), /^text\/html/);
    assert.ok(!res.body.includes('<div id="app">'), 'never the SPA');
    pages.add(res.body);
  }
  assert.equal(pages.size, 1, 'one body for every unknown token');
  assert.notEqual(known.body, [...pages][0]);
});

test('FR-20: rate limit per IP — 30 requests in a minute pass, the 31st → 429; another IP passes', async () => {
  const { cert } = await certified();
  const addr = '192.0.2.77';
  for (let i = 1; i <= 30; i++) {
    const res = await f.verify(api, i % 2 ? cert.verifyPath : '/verify/unknown', addr);
    assert.notEqual(res.statusCode, 429, `request ${i}`);
  }
  const limited = await f.verify(api, cert.verifyPath, addr);
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers['retry-after'], '60');
  assert.match(limited.body, /dir="rtl"/);
  assert.equal((await f.verify(api, cert.verifyPath, '192.0.2.78')).statusCode, 200);
  clock.now += 60_000;
  assert.equal((await f.verify(api, cert.verifyPath, addr)).statusCode, 200, 'next window');
});

test('FR-20: unknown and known tokens answer in about the same time (mean difference < 5 ms)', async () => {
  const { cert } = await certified();
  const unknown = `/verify/${'B'.repeat(43)}`;
  const time = async (path: string) => {
    const t0 = process.hrtime.bigint();
    await f.verify(api, path, ip());
    return Number(process.hrtime.bigint() - t0) / 1e6;
  };
  for (let i = 0; i < 10; i++) await time(i % 2 ? unknown : cert.verifyPath); // warm up
  let known = 0;
  let missing = 0;
  const n = 60;
  for (let i = 0; i < n; i++) {
    known += await time(cert.verifyPath);
    missing += await time(unknown);
  }
  const diff = Math.abs(known - missing) / n;
  assert.ok(diff < 5, `mean difference ${diff.toFixed(2)} ms`);
});
