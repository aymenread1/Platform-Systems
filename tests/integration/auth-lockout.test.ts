// FIX-05 / gate D-25 (FR-01 critical): targeted lockout of a known email. Before: 3 codes per email
// per 15 minutes whoever asked, so a stranger's address could take all 3 and burn the newest, and
// the holder could not get a code for 15 minutes. Now the 3 are counted per (email, address), under
// a ceiling of 10 per email whatever the address; codes still die after 5 wrong guesses (FR-01),
// so brute force per email stays ≤ 10 × 5 guesses per 15 minutes and ≤ 3 × 5 from one address.
// Techniques: scenario (attack, then the holder), BVA at 2/3/4 per pair and 9/10/11 per email and
// at the 15:00 edge, a 2×2×2 decision table of the three request limits, a concurrency test, a
// fast-check property of the brute-force bound, and the OTP body limit (4 KiB) at 4095/4096/4097.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../apps/server/src/app.ts';
import * as h from './helpers.ts';

const { MIN, HOUR, USERS } = h;
const WINDOW = 15 * MIN;
const dbs = h.openDbs();
let clock = Date.parse('2026-12-01T08:00:00.000Z');
let server: FastifyInstance;
const sent: Array<{ to: string; code: string }> = [];

before(async () => {
  await h.prepare(dbs);
  server = await buildApp({
    sql: dbs.db,
    auth: {
      hmacKey: Buffer.alloc(32, 7),
      certKeys: { current: Buffer.alloc(32, 9) },
      mailer: { sendOtp: async (to, code) => void sent.push({ to, code }) },
      now: () => new Date(clock),
    },
  });
});
beforeEach(async () => {
  await h.reset(dbs);
  sent.length = 0;
  clock += 2 * 24 * HOUR;
  await h.seed(dbs);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const HOLDER = USERS.trainee.email;
const HOLDER_IP = '10.0.0.1';
const post = (url: string, payload: object | string, ip: string) =>
  server.inject({
    method: 'POST',
    url,
    payload,
    remoteAddress: ip,
    headers: { 'content-type': 'application/json' },
  });
const request = (email: string, ip: string) => post('/api/v1/auth/otp/request', { email }, ip);
const verify = (email: string, code: string, ip: string) =>
  post('/api/v1/auth/otp/verify', { email, code }, ip);
const lastCode = (email: string) => sent.filter((m) => m.to === email).at(-1)?.code ?? '';
const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');
const attacker = (i: number) => `198.51.100.${i}`;
const challenges = (email: string) =>
  h.unrestricted(
    dbs,
    ['otp_challenges'],
    (tx) => tx`select attempts from otp_challenges where email = ${email} order by id`,
  );

test('FR-01: targeted lockout — a stranger takes 3 codes and burns the newest; the holder still signs in', async () => {
  for (let i = 0; i < 3; i++) assert.equal((await request(HOLDER, attacker(1))).statusCode, 202);
  const burned = lastCode(HOLDER);
  for (let i = 0; i < 5; i++) await verify(HOLDER, wrong(burned), attacker(1));
  assert.equal((await request(HOLDER, attacker(1))).statusCode, 429, 'the stranger is capped');
  // The holder's own address still has its quota, and its code is the newest one.
  assert.equal((await request(HOLDER, HOLDER_IP)).statusCode, 202);
  const res = await verify(HOLDER, lastCode(HOLDER), HOLDER_IP);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { role: 'trainee' });
});

test('FR-01: 3 codes per (email, address) — #2, #3 accepted, #4 → 429 Retry-After 900; 14:59 / 15:00 edge', async () => {
  const start = clock;
  for (let i = 1; i <= 3; i++) assert.equal((await request(HOLDER, HOLDER_IP)).statusCode, 202);
  const fourth = await request(HOLDER, HOLDER_IP);
  assert.equal(fourth.statusCode, 429);
  assert.equal(fourth.headers['retry-after'], '900');
  assert.equal((await request(HOLDER, attacker(9))).statusCode, 202, 'another address unaffected');
  clock = start + WINDOW - 1000;
  assert.equal((await request(HOLDER, HOLDER_IP)).headers['retry-after'], '1');
  clock = start + WINDOW;
  assert.equal((await request(HOLDER, HOLDER_IP)).statusCode, 202);
});

test('FR-01: ceiling 10 codes per email whatever the address — #9, #10 accepted, #11 → 429; 15:00 edge', async () => {
  const start = clock;
  for (let i = 1; i <= 10; i++) {
    assert.equal((await request(HOLDER, attacker(i))).statusCode, 202, `#${i}`);
  }
  const over = await request(HOLDER, HOLDER_IP);
  assert.equal(over.statusCode, 429);
  assert.equal(over.headers['retry-after'], '900');
  assert.equal((await request(USERS.admin.email, HOLDER_IP)).statusCode, 202, 'other email');
  clock = start + WINDOW - 1;
  assert.equal((await request(HOLDER, HOLDER_IP)).statusCode, 429);
  clock = start + WINDOW;
  assert.equal((await request(HOLDER, HOLDER_IP)).statusCode, 202);
});

// Decision table: pair quota full × email ceiling full × address limit (20) full → 202 iff none.
for (const pairFull of [false, true]) {
  for (const emailFull of [false, true]) {
    for (const ipFull of [false, true]) {
      const label = `pair=${pairFull} email=${emailFull} ip=${ipFull}`;
      test(`FR-01: request limits decision table — ${label}`, async () => {
        const email = 'x@unknown.sa';
        const ip = '203.0.113.50';
        if (pairFull) for (let i = 0; i < 3; i++) await request(email, ip);
        if (emailFull) {
          for (let i = pairFull ? 4 : 1; i <= 10; i++) await request(email, attacker(i));
        }
        if (ipFull) {
          const used = pairFull ? 3 : 0;
          for (let i = used + 1; i <= 20; i++) await request(`fill${i}@unknown.sa`, ip);
        }
        const res = await request(email, ip);
        const limited = pairFull || emailFull || ipFull;
        assert.equal(res.statusCode, limited ? 429 : 202, label);
      });
    }
  }
}

test('FR-01: stress — 40 concurrent requests for one email from 20 addresses issue exactly 10 codes', async () => {
  const results = await Promise.all(
    Array.from({ length: 40 }, (_, i) => request(HOLDER, attacker((i % 20) + 1))),
  );
  assert.equal(results.filter((r) => r.statusCode === 202).length, 10);
  assert.equal(results.filter((r) => r.statusCode === 429).length, 30);
  assert.equal((await challenges(HOLDER)).length, 10);
});

test('FR-01: property — brute force from any mix of addresses stays ≤ 5 guesses per code, ≤ 50 per window', async () => {
  const step = fc.record({ addr: fc.integer({ min: 1, max: 6 }), ask: fc.boolean() });
  await fc.assert(
    fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 40 }), async (steps) => {
      await h.reset(dbs);
      clock += 2 * 24 * HOUR;
      await h.seed(dbs);
      let accepted = 0;
      for (const s of steps) {
        if (s.ask) accepted += (await request(HOLDER, attacker(s.addr))).statusCode === 202 ? 1 : 0;
        else for (let i = 0; i < 6; i++) await verify(HOLDER, '000000', attacker(s.addr + 10 * i));
      }
      const rows = await challenges(HOLDER);
      assert.equal(rows.length, accepted);
      assert.ok(accepted <= 10);
      assert.ok(rows.every((r) => r.attempts <= 5));
      assert.ok(rows.reduce((n, r) => n + r.attempts, 0) <= 50);
    }),
    { numRuns: 15 },
  );
});

// Gate D-34: the unauthenticated OTP routes take at most 4 KiB (Fastify's default was 1 MiB). The
// payload is padded with JSON whitespace, so the bytes under the limit are a valid body.
const LIMIT = 4096;
const padded = (body: object, bytes: number) => {
  const json = JSON.stringify(body);
  return json.slice(0, -1) + ' '.repeat(bytes - json.length) + json.slice(-1);
};
for (const [route, body, ok] of [
  ['request', { email: HOLDER }, 202],
  ['verify', { email: HOLDER, code: '000000' }, 401],
] as const) {
  for (const bytes of [LIMIT - 1, LIMIT, LIMIT + 1]) {
    test(`FR-01: otp/${route} body of ${bytes} bytes → ${bytes > LIMIT ? 'refused before parsing (400)' : ok}`, async () => {
      const payload = padded(body, bytes);
      assert.equal(Buffer.byteLength(payload), bytes);
      const res = await post(`/api/v1/auth/otp/${route}`, payload, HOLDER_IP);
      assert.equal(res.statusCode, bytes > LIMIT ? 400 : ok);
      assert.match(String(res.headers['content-type']), /problem\+json|application\/json/);
      const stored = (await challenges(HOLDER)).length;
      assert.equal(stored, route === 'request' && bytes <= LIMIT ? 1 : 0);
    });
  }
}
