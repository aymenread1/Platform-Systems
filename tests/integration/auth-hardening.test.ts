// T-03 (deferred from the T-02 review), FR-01/FR-02 critical path: per-IP verify limit
// (robust BVA at 29/30/31 and at the 15-minute edge, stress), 24-hour cleanup of OTP challenges
// and verify hits (BVA at 24:00:00 / +1ms, bounded batch), and statement_timeout on app connections.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../apps/server/src/app.ts';
import { connectDb } from '../../apps/server/src/db/client.ts';
import * as h from './helpers.ts';

const { MIN, HOUR, USERS } = h;
const dbs = h.openDbs();
let clock = Date.parse('2026-12-01T08:00:00.000Z');
let server: FastifyInstance;

before(async () => {
  await h.prepare(dbs);
  server = await buildApp({
    sql: dbs.db,
    auth: {
      hmacKey: Buffer.alloc(32, 7),
      certKeys: { current: Buffer.alloc(32, 9) },
      mailer: { sendOtp: async () => {} },
      now: () => new Date(clock),
    },
  });
});
beforeEach(async () => {
  await h.reset(dbs);
  clock += 2 * 24 * HOUR;
  await h.seed(dbs);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const verify = (ip: string, email: string = USERS.trainee.email, code = '000000') =>
  server.inject({
    method: 'POST',
    url: '/api/v1/auth/otp/verify',
    payload: { email, code },
    remoteAddress: ip,
  });
const request = (email: string, ip = '10.0.0.1') =>
  server.inject({
    method: 'POST',
    url: '/api/v1/auth/otp/request',
    payload: { email },
    remoteAddress: ip,
  });

test('FR-01: verify limit 30 per IP per 15 min — #29, #30 pass, #31 → 429 Retry-After 900', async () => {
  for (let i = 1; i <= 30; i++) {
    assert.equal((await verify('10.5.5.5')).statusCode, 401, `#${i}`);
  }
  const over = await verify('10.5.5.5');
  assert.equal(over.statusCode, 429);
  assert.equal(over.headers['retry-after'], '900');
  assert.match(String(over.headers['content-type']), /problem\+json/);
  assert.equal((await verify('10.5.5.6')).statusCode, 401, 'other IP unaffected');
});

test('FR-01: verify limit window edge — 14:59 still 429 (Retry-After 1), 15:00 allowed', async () => {
  const start = clock;
  for (let i = 0; i < 30; i++) await verify('10.6.6.6');
  clock = start + 15 * MIN - 1000;
  const late = await verify('10.6.6.6');
  assert.equal(late.statusCode, 429);
  assert.equal(late.headers['retry-after'], '1');
  clock = start + 15 * MIN;
  assert.equal((await verify('10.6.6.6')).statusCode, 401);
});

test('FR-01: a limited verify never signs in, even with the right code', async () => {
  for (let i = 0; i < 30; i++) await verify('10.7.7.7', USERS.admin.email);
  // The code is irrelevant: the limit is checked before the code.
  const res = await verify('10.7.7.7', USERS.admin.email, '123456');
  assert.equal(res.statusCode, 429);
  assert.equal(res.headers['set-cookie'], undefined);
  assert.equal(await h.countRows(dbs, 'sessions'), 0);
});

test('FR-01: verify limit groups IPv6 by /64 and IPv4-mapped addresses with IPv4', async () => {
  for (let i = 1; i <= 30; i++) await verify(`2001:db8:5:5::${i.toString(16)}`);
  assert.equal((await verify('2001:db8:5:5:ffff::1')).statusCode, 429);
  assert.equal((await verify('2001:db8:5:6::1')).statusCode, 401);
  for (let i = 0; i < 30; i++) await verify('10.8.8.8');
  assert.equal((await verify('::ffff:10.8.8.8')).statusCode, 429);
});

test('FR-01: stress — 200 concurrent verifies from one IP: exactly 30 counted, 170 limited', async () => {
  const results = await Promise.all(Array.from({ length: 200 }, () => verify('10.9.9.9')));
  assert.equal(results.filter((r) => r.statusCode === 401).length, 30);
  assert.equal(results.filter((r) => r.statusCode === 429).length, 170);
});

async function challengeEmails(): Promise<string[]> {
  const rows = await h.unrestricted(
    dbs,
    ['otp_challenges'],
    (tx) => tx`
    select email from otp_challenges order by id`,
  );
  return rows.map((r) => String(r.email));
}

test('FR-01: OTP challenges are kept at exactly 24:00:00 old and deleted at 24:00:00.001', async () => {
  const start = clock;
  await request('old@bank-a.sa');
  clock = start + 24 * HOUR;
  await request('at-24h@bank-a.sa');
  assert.deepEqual(await challengeEmails(), ['old@bank-a.sa', 'at-24h@bank-a.sa']);
  clock = start + 24 * HOUR + 1;
  await request('after@bank-a.sa');
  assert.deepEqual(await challengeEmails(), ['at-24h@bank-a.sa', 'after@bank-a.sa']);
});

test('FR-01: verify hits are cleaned with the same 24-hour boundary', async () => {
  const start = clock;
  await verify('10.1.1.1');
  clock = start + 24 * HOUR;
  await verify('10.1.1.2');
  assert.equal(await h.countRows(dbs, 'otp_verify_hits'), 2);
  clock = start + 24 * HOUR + 1;
  await verify('10.1.1.3');
  assert.equal(await h.countRows(dbs, 'otp_verify_hits'), 2);
});

test('FR-01: cleanup is bounded — one request deletes at most 100 old challenges', async () => {
  await h.unrestricted(
    dbs,
    ['otp_challenges'],
    (tx) => tx`
    insert into otp_challenges (email, code_hash, requested_ip, created_at, expires_at)
    select 'bulk' || g || '@bank-a.sa', ${Buffer.alloc(32)}, '10.0.0.9',
           ${new Date(clock - 48 * HOUR)}, ${new Date(clock - 47 * HOUR)}
    from generate_series(1, 150) g`,
  );
  await request('fresh@bank-a.sa');
  assert.equal(await h.countRows(dbs, 'otp_challenges'), 51);
  await request('fresh2@bank-a.sa');
  assert.equal(await h.countRows(dbs, 'otp_challenges'), 2);
});

test('FR-01: the app role has no privilege on otp_verify_hits and only the intended functions', async () => {
  const [t] = await dbs.owner`
    select count(*)::int as n from information_schema.role_table_grants
    where grantee = 'beh_app' and table_name = 'otp_verify_hits'`;
  assert.equal(t?.n, 0);
  const fns: Array<[string, boolean]> = [
    ['auth_session_touch(bytea, timestamptz)', true],
    // T-04: logout now also writes its audit row, so it takes the client IP.
    ['auth_session_end(bytea, inet)', true],
    ['auth_verify_limit(inet, timestamptz)', true],
    ['auth_session_clear()', false],
    ['auth_purge()', false],
    ['auth_revoke_on_disable()', false],
  ];
  for (const [fn, expected] of fns) {
    const [r] = await dbs.owner`select has_function_privilege('beh_app', ${fn}, 'execute') as ok`;
    assert.equal(r?.ok, expected, fn);
  }
});

test('FR-02: app connections cancel a statement after statement_timeout (default 5s)', async () => {
  const fast = connectDb(h.appUrl, 200);
  const normal = connectDb(h.appUrl);
  try {
    await assert.rejects(fast`select pg_sleep(2)`, (e: { code?: string }) => e.code === '57014');
    const [ok] = await fast`select 1 as one`;
    assert.equal(ok?.one, 1, 'the pool keeps working after a cancel');
    const [s] = await normal`show statement_timeout`;
    assert.equal(s?.statement_timeout, '5s');
  } finally {
    await fast.end();
    await normal.end();
  }
});
