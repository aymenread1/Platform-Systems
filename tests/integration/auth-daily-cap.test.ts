// FIX-17 / gate D2-02 (FR-01 critical): the per-email cap over 24 hours across all addresses
// (029_otp_daily_cap.sql). BVA on wrong guesses counted (29 / 30 / 31) and on codes issued
// (29 / 30 / 31), the window edge (24 h − 1 s / 24 h), the right code refused once the cap is
// reached, the alert (`auth.login.failure` with reason `daily_cap`), unknown emails counted alike,
// the holder's normal sign-in once the window has passed, and (gate L2) another email unaffected,
// the code-count window edge and 10 parallel guesses at 29 (exactly one counted).
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../apps/server/src/app.ts';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';

const { MIN, HOUR, USERS } = h;
const DAY = 24 * HOUR;
const KEY = Buffer.alloc(32, 7);
const dbs = h.openDbs();
let clock = Date.parse('2026-12-01T08:00:00.000Z');
let server: FastifyInstance;
const sent: Array<{ to: string; code: string }> = [];

before(async () => {
  await h.prepare(dbs);
  server = await buildApp({
    sql: dbs.db,
    auth: {
      hmacKey: KEY,
      certKeys: { current: Buffer.alloc(32, 9) },
      mailer: { sendOtp: async (to, code) => void sent.push({ to, code }) },
      now: () => new Date(clock),
    },
  });
});
beforeEach(async () => {
  await h.reset(dbs);
  sent.length = 0;
  clock += 3 * DAY;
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
const post = (url: string, payload: object, ip: string) =>
  server.inject({ method: 'POST', url, payload, remoteAddress: ip });
const request = (email: string, ip = HOLDER_IP) => post('/api/v1/auth/otp/request', { email }, ip);
const verify = (email: string, code: string, ip = HOLDER_IP) =>
  post('/api/v1/auth/otp/verify', { email, code }, ip);
const lastCode = (email: string) => sent.filter((m) => m.to === email).at(-1)?.code ?? '';
const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

/**
 * `attempts.length` past challenges of `email`, from many addresses, created `age` ms ago (one
 * minute apart, oldest first), each with its count of wrong guesses. `code` makes the newest one
 * a live challenge for that code (still within its 10 minutes).
 */
async function history(email: string, attempts: number[], age: number, code?: string) {
  await h.unrestricted(dbs, ['otp_challenges'], async (tx) => {
    for (const [i, n] of attempts.entries()) {
      const at = new Date(clock - age + i * MIN);
      const live = code !== undefined && i === attempts.length - 1;
      const hash = live
        ? createHmac('sha256', KEY).update(`${email}\n${code}`).digest()
        : randomBytes(32);
      await tx`insert into otp_challenges (email, code_hash, requested_ip, created_at, expires_at, attempts)
               values (${email}, ${hash}, ${`198.51.100.${(i % 50) + 1}`}, ${at},
                       ${new Date(at.getTime() + 10 * MIN)}, ${n})`;
    }
  });
}
/** `total` wrong guesses spread over challenges of at most 5 each. */
const spread = (total: number) =>
  Array.from({ length: Math.ceil(total / 5) }, (_, i) => Math.min(5, total - 5 * i));

test('FR-01: daily cap BVA — 29 wrong guesses in 24 h: a new code is issued and the holder signs in', async () => {
  await history(HOLDER, spread(29), 20 * HOUR);
  assert.equal((await request(HOLDER)).statusCode, 202);
  const res = await verify(HOLDER, lastCode(HOLDER));
  assert.equal(res.statusCode, 200);
});

test('FR-01: daily cap BVA — the 30th wrong guess is checked, then even the right code is refused', async () => {
  await history(HOLDER, spread(29), 20 * HOUR);
  assert.equal((await request(HOLDER)).statusCode, 202);
  const code = lastCode(HOLDER);
  assert.equal((await verify(HOLDER, wrong(code))).statusCode, 401, 'guess 30 is checked');
  assert.equal((await verify(HOLDER, code)).statusCode, 401, 'cap reached: the right code too');
  const again = await request(HOLDER);
  assert.equal(again.statusCode, 429, 'no new code once the cap is reached');
  // The oldest counted guess is 20 h old: the cap lifts in 4 h.
  assert.equal(again.headers['retry-after'], String(4 * 3600));
});

test('FR-01: daily cap BVA — 30 and 31 wrong guesses: request 429, a live right code 401 and unchanged', async () => {
  for (const total of [30, 31]) {
    await h.reset(dbs);
    await h.seed(dbs);
    clock += 3 * DAY;
    await history(HOLDER, [...spread(total), 0], 20 * HOUR, '123456');
    assert.equal((await request(HOLDER)).statusCode, 429, `${total}`);
    assert.equal((await verify(HOLDER, '123456')).statusCode, 401, `${total}`);
    const [live] = await h.unrestricted(
      dbs,
      ['otp_challenges'],
      (tx) => tx`select attempts, used_at from otp_challenges order by id desc limit 1`,
    );
    assert.deepEqual(live, { attempts: 0, used_at: null }, `${total}: the challenge is untouched`);
  }
});

test('FR-01: daily cap BVA — codes issued in 24 h: 29 → the 30th is sent; 30 and 31 → 429', async () => {
  for (const [codes, want] of [
    [29, 202],
    [30, 429],
    [31, 429],
  ] as const) {
    await h.reset(dbs);
    await h.seed(dbs);
    clock += 3 * DAY;
    await history(HOLDER, Array(codes).fill(0), 23 * HOUR);
    const res = await request(HOLDER);
    assert.equal(res.statusCode, want, `${codes}`);
    if (want === 429) assert.equal(res.headers['retry-after'], String(3600), `${codes}`);
  }
});

test('FR-01: daily cap — window edge 24 h − 1 s refused, 24 h free; the holder then signs in normally', async () => {
  // Six challenges of 5 wrong guesses, the oldest 24 h − 1 s old: all 30 still counted.
  await history(HOLDER, Array(6).fill(5), DAY - 1000);
  const refused = await request(HOLDER);
  assert.equal(refused.statusCode, 429);
  assert.equal(refused.headers['retry-after'], '1');
  clock += 1000;
  // The oldest failing challenge (5 guesses) left the window: 25 counted, below the cap.
  assert.equal((await request(HOLDER)).statusCode, 202);
  const res = await verify(HOLDER, lastCode(HOLDER));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { role: 'trainee' });
});

test('FR-01: daily cap — every address counts, unknown emails alike, and each refusal is audited', async () => {
  const unknown = 'nobody@bank-a.sa';
  for (const email of [HOLDER, unknown]) await history(email, Array(30).fill(0), 10 * HOUR);
  for (const ip of ['10.0.0.9', '203.0.113.7', '2001:db8::1']) {
    assert.equal((await request(HOLDER, ip)).statusCode, 429, ip);
    assert.equal((await request(unknown, ip)).statusCode, 429, `unknown ${ip}`);
  }
  const rows = await a.auditRows(dbs, 'auth.login.failure');
  const capped = rows.filter((r) => (r.meta as { reason?: string })?.reason === 'daily_cap');
  assert.equal(capped.length, 2, 'one alert row per email; repeats are folded (024)');
  assert.equal(sent.length, 0, 'no mail sent while capped');
});

/** Wrong guesses of `email` counted in the last 24 h, as stored. */
const counted = async (email: string) => {
  const [r] = await h.unrestricted(
    dbs,
    ['otp_challenges'],
    (tx) => tx`select coalesce(sum(attempts), 0)::int as n from otp_challenges
               where email = ${email} and created_at > ${new Date(clock - DAY)}`,
  );
  return Number(r?.n);
};

test('FR-01 (gate L2): a capped email never affects another — the other requests and signs in', async () => {
  await history(HOLDER, Array(30).fill(0), 10 * HOUR);
  await history(HOLDER, spread(30), 10 * HOUR);
  assert.equal((await request(HOLDER)).statusCode, 429);
  const other = USERS.manager.email;
  assert.equal((await request(other)).statusCode, 202, 'same IP, other email');
  const res = await verify(other, lastCode(other));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { role: 'manager' });
  assert.equal(sent.filter((m) => m.to === HOLDER).length, 0);
});

test('FR-01 (gate L2): code-count window edge — 30 codes, oldest 24 h − 1 s → 429 (1 s); at 24 h → 202', async () => {
  await history(HOLDER, Array(30).fill(0), DAY - 1000);
  const refused = await request(HOLDER);
  assert.equal(refused.statusCode, 429);
  assert.equal(refused.headers['retry-after'], '1');
  clock += 1000;
  assert.equal((await request(HOLDER)).statusCode, 202, 'the oldest code left the window: 29');
  assert.equal((await verify(HOLDER, lastCode(HOLDER))).statusCode, 200);
});

test('FR-01 (gate L2): concurrency at the cap — 10 parallel wrong guesses at 29: exactly one counted', async () => {
  await history(HOLDER, spread(29), 20 * HOUR);
  assert.equal((await request(HOLDER)).statusCode, 202, 'a live code at 29');
  const code = lastCode(HOLDER);
  assert.equal(await counted(HOLDER), 29);
  const answers = await Promise.all(
    Array.from({ length: 10 }, (_, i) => verify(HOLDER, wrong(code), `192.0.2.${i + 1}`)),
  );
  assert.deepEqual(
    answers.map((r) => r.statusCode),
    Array(10).fill(401),
  );
  assert.equal(await counted(HOLDER), 30, 'one guess counted to 30, the other nine refused');
  assert.equal(
    (await verify(HOLDER, code, '192.0.2.50')).statusCode,
    401,
    'capped: right code too',
  );
  assert.equal(await counted(HOLDER), 30);
});
