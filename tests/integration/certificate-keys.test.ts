// T-20 review (FR-19, FR-20) critical: the verify key is CERT_VERIFY_KEY, not the OTP key —
// changing the OTP key changes no link; rotation (new key, old one as previous) keeps the holder's
// link and the printed one; a certificate no configured key issued → 409 CERTIFICATE_KEY_RETIRED
// for the holder (JSON and PDF) while its printed link still verifies; IPv6 clients share the
// verify limit per /64; request logs never carry a verify token or a query string.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { CERTIFICATE_KEY_RETIRED, certificateSchema } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../apps/server/src/app.ts';
import type { CertKeys } from '../../apps/server/src/modules/certificates/token.ts';
import * as f from './final-helpers.ts';
import * as h from './helpers.ts';
import type * as p from './placement-helpers.ts';

const dbs = h.openDbs();
const clock: p.Clock = { now: Date.parse('2026-12-01T08:00:00.000Z') };
const KEY_A = Buffer.alloc(32, 0xa);
const KEY_B = Buffer.alloc(32, 0xb);
let key: Map<string, f.KeyRow>;
const servers: FastifyInstance[] = [];
let ids: Record<h.UserKey, string>;

function server(certKeys: CertKeys, hmacKey = Buffer.alloc(32, 7), lines?: string[]) {
  const logger = lines
    ? { level: 'info', stream: { write: (l: string) => void lines.push(l) } }
    : false;
  return buildApp({
    sql: dbs.db,
    logger,
    auth: {
      hmacKey,
      certKeys,
      mailer: { sendOtp: async () => {} },
      now: () => new Date(clock.now),
    },
  }).then((s) => {
    servers.push(s);
    return s;
  });
}
const api = (s: FastifyInstance): f.Api => ({ server: s, dbs, clock });

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  key = await f.answerKey(dbs);
});
beforeEach(async () => {
  await h.reset(dbs);
  ids = await h.seed(dbs);
});
after(async () => {
  for (const s of servers) await s.close();
  await h.reset(dbs);
  await dbs.db.end();
  await dbs.owner.end();
});

/** A trainee certified by a server using `keys`; returns the holder's verify path. */
async function certifiedUnder(keys: CertKeys) {
  const a = api(await server(keys));
  const t = await f.trainee(dbs, h.BANK_A, 7);
  await f.takeFinal(a, t, key, 50);
  const res = await f.call(a, t, 'GET', f.URL_CERT);
  return { t, path: certificateSchema.parse(res.json()).verifyPath };
}

test('FR-19: changing OTP_HMAC_KEY changes no certificate link (separate secret)', async () => {
  const { t, path } = await certifiedUnder({ current: KEY_A });
  const other = api(await server({ current: KEY_A }, Buffer.alloc(32, 0x77)));
  const again = certificateSchema.parse((await f.call(other, t, 'GET', f.URL_CERT)).json());
  assert.equal(again.verifyPath, path);
  assert.equal((await f.verify(other, path, '198.51.100.1')).statusCode, 200);
});

test('FR-19: rotation — new current key, old one previous: the holder keeps the same, working link', async () => {
  const { t, path } = await certifiedUnder({ current: KEY_A });
  const rotated = api(await server({ current: KEY_B, previous: KEY_A }));
  const view = certificateSchema.parse((await f.call(rotated, t, 'GET', f.URL_CERT)).json());
  assert.equal(view.verifyPath, path);
  assert.equal((await f.verify(rotated, path, '198.51.100.2')).statusCode, 200);
  // a certificate issued after the rotation uses the new key
  const t2 = await f.trainee(dbs, h.BANK_A, 7);
  await f.takeFinal(rotated, t2, key, 50);
  const newer = certificateSchema.parse((await f.call(rotated, t2, 'GET', f.URL_CERT)).json());
  const onlyB = api(await server({ current: KEY_B }));
  const viaB = certificateSchema.parse((await f.call(onlyB, t2, 'GET', f.URL_CERT)).json());
  assert.equal(viaB.verifyPath, newer.verifyPath);
});

test('FR-19: a certificate no configured key issued → 409 KEY_RETIRED (JSON and PDF); its printed link still verifies', async () => {
  const { t, path } = await certifiedUnder({ current: KEY_A });
  const retired = api(await server({ current: KEY_B }));
  for (const url of [f.URL_CERT, '/api/v1/learn/certificate.pdf']) {
    const res = await f.call(retired, t, 'GET', url);
    assert.equal(res.statusCode, 409, url);
    assert.equal(res.json().type, CERTIFICATE_KEY_RETIRED);
    assert.equal(res.headers['content-disposition'], undefined);
  }
  const page = await f.verify(retired, path, '198.51.100.3');
  assert.equal(page.statusCode, 200, 'verification is by the stored hash, not by a key');
  assert.ok(page.body.includes('الشهادة صالحة'));
});

test('FR-20: IPv6 clients of one /64 share the 30/min limit; another /64 does not', async () => {
  const { path } = await certifiedUnder({ current: KEY_A });
  const s = api(servers.at(-1) as FastifyInstance);
  for (let i = 1; i <= 30; i++) {
    const res = await f.verify(s, path, `2001:db8:5:6::${i.toString(16)}`);
    assert.equal(res.statusCode, 200, `request ${i}`);
  }
  const same = await f.verify(s, path, '2001:db8:5:6:ffff:ffff:ffff:ffff');
  assert.equal(same.statusCode, 429, 'the 31st from the same /64');
  assert.equal((await f.verify(s, path, '2001:db8:5:7::1')).statusCode, 200, 'next /64');
});

test('FR-20/FR-16: request logs carry the path only — no verify token, no query (names, e-mails)', async () => {
  const lines: string[] = [];
  const { path } = await certifiedUnder({ current: KEY_A });
  const logged = api(await server({ current: KEY_A }, undefined, lines));
  const admin = { id: ids.admin, bank: h.BANK_A };
  assert.equal((await f.verify(logged, path, '198.51.100.4')).statusCode, 200);
  assert.equal(
    (await f.verify(logged, `${path}?ref=sara@bank.sa`, '198.51.100.4')).statusCode,
    200,
  );
  await f.call(logged, admin, 'GET', '/api/v1/reports/trainees?q=sara%40bank-a.sa');
  await f.call(logged, admin, 'GET', `/api/v1/reports/trainees?q=${encodeURIComponent('سارة')}`);
  const text = lines.join('');
  const token = path.slice('/verify/'.length);
  assert.ok(lines.length >= 8, 'request lines were logged');
  assert.equal(text.includes(token), false, 'no verify token');
  for (const secret of ['sara', '%40', encodeURIComponent('سارة'), 'سارة', '?q=', '?ref=']) {
    assert.equal(text.includes(secret), false, `no ${secret}`);
  }
  assert.ok(text.includes('"url":"/verify/<redacted>"'));
  assert.ok(text.includes('"url":"/api/v1/reports/trainees"'));
});
