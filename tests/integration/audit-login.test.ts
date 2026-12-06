// T-04 / FR-22 (critical): sign-in and logout are logged inside the auth functions, atomically.
// Every success writes one row; a failure writes one row with its reason, except that repeats of
// one address and reason within 15 minutes are counted and written as one failure_repeat row when
// the window ends (T-26, decision table in audit-burst.test.ts). Unknown emails leave no trace of
// the address; neither the code nor its hash is ever stored in the log.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../apps/server/src/app.ts';
import { hashCode } from '../../apps/server/src/modules/auth/service.ts';
import * as h from './helpers.ts';

const { USERS, MIN, HOUR } = h;
const dbs = h.openDbs();
const KEY = Buffer.alloc(32, 7);
let clock = Date.parse('2026-12-01T08:00:00.000Z');
let ids: Record<h.UserKey, string>;
let server: FastifyInstance;
const sent: string[] = [];

before(async () => {
  await h.prepare(dbs);
  server = await buildApp({
    sql: dbs.db,
    trustProxy: ['127.0.0.1'],
    auth: {
      hmacKey: KEY,
      certKeys: { current: Buffer.alloc(32, 9) },
      mailer: { sendOtp: async (_to, code) => void sent.push(code) },
      now: () => new Date(clock),
    },
  });
});
beforeEach(async () => {
  await h.reset(dbs);
  clock += 24 * HOUR;
  sent.length = 0;
  ids = await h.seed(dbs);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

let ipSeq = 0;
const nextIp = () => `198.51.100.${(ipSeq++ % 250) + 1}`;
const post = (url: string, payload: object, ip = nextIp()) =>
  server.inject({ method: 'POST', url, payload, headers: { 'x-forwarded-for': ip } });
async function codeFor(email: string): Promise<string> {
  await post('/api/v1/auth/otp/request', { email });
  return sent.at(-1) ?? '';
}
const verify = (email: string, code: string, ip?: string) =>
  post('/api/v1/auth/otp/verify', { email, code }, ip);
const rows = () =>
  h.unrestricted(
    dbs,
    ['audit_log'],
    (tx) => tx`select *, host(ip) as host from audit_log order by id`,
  );
/** The owner job's flush of every open window (T-26). */
const flushAll = () =>
  dbs.owner.begin(async (tx) => {
    await tx`select set_config('app.ops', 'on', true)`;
    await tx`select audit_login_flush(null, null, null)`;
  });
const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

test('FR-22: a successful sign-in is logged with actor, bank, client IP and no meta', async () => {
  const code = await codeFor(USERS.admin.email);
  assert.equal((await verify(USERS.admin.email, code, '203.0.113.7')).statusCode, 200);
  const [r, ...rest] = await rows();
  assert.equal(rest.length, 0);
  assert.equal(r?.action, 'auth.login.success');
  assert.equal(r?.actor_id, ids.admin);
  assert.equal(r?.tenant_id, h.BANK_A);
  assert.equal(r?.host, '203.0.113.7');
  assert.deepEqual(r?.meta, {});
});

test('FR-22: a platform admin sign-in is logged with no bank', async () => {
  await verify(USERS.platform.email, await codeFor(USERS.platform.email));
  const [r] = await rows();
  assert.equal(r?.action, 'auth.login.success');
  assert.equal(r?.actor_id, ids.platform);
  assert.equal(r?.tenant_id, null);
});

// Each failure class of FR-01 maps to one reason; the HTTP answer stays the generic 401.
const FAILURES: Array<[string, (email: string) => Promise<string>]> = [
  ['no_code', async () => '123456'],
  ['wrong_code', async (e) => wrong(await codeFor(e))],
  [
    'used',
    async (e) => {
      const c = await codeFor(e);
      await verify(e, c);
      return c;
    },
  ],
  [
    'locked',
    async (e) => {
      const c = await codeFor(e);
      for (let i = 0; i < 5; i++) await verify(e, wrong(c));
      return c;
    },
  ],
  [
    'expired',
    async (e) => {
      const c = await codeFor(e);
      clock += 10 * MIN + 1;
      return c;
    },
  ],
  [
    'inactive',
    async (e) => {
      const c = await codeFor(e);
      await h.unrestricted(
        dbs,
        ['users'],
        (tx) => tx`update users set active = false where email = ${e}`,
      );
      return c;
    },
  ],
];
for (const [reason, arrange] of FAILURES) {
  test(`FR-22: failed sign-in (${reason}) is logged with the user as actor and the reason`, async () => {
    const code = await arrange(USERS.trainee.email);
    const before = (await rows()).length;
    assert.equal((await verify(USERS.trainee.email, code)).statusCode, 401);
    const after = await rows();
    assert.equal(after.length, before + 1);
    const r = after.at(-1);
    assert.equal(r?.action, 'auth.login.failure');
    assert.equal(r?.actor_id, ids.trainee);
    assert.equal(r?.tenant_id, h.BANK_A);
    assert.deepEqual(r?.meta, { reason });
  });
}

test('FR-22: unknown email — failure logged with no actor and no bank; the email is not stored', async () => {
  const email = 'nobody.here@unknown-bank.sa';
  await codeFor(email); // stored challenge, never delivered
  await verify(email, '000000');
  const [r] = await rows();
  assert.equal(r?.action, 'auth.login.failure');
  assert.equal(r?.actor_id, null);
  assert.equal(r?.tenant_id, null);
  assert.deepEqual(r?.meta, { reason: 'wrong_code' });
  assert.ok(!JSON.stringify(r).includes('nobody'));
});

test('FR-22: neither the code nor its hash ever appears in the audit log', async () => {
  const code = await codeFor(USERS.manager.email);
  await verify(USERS.manager.email, wrong(code));
  await verify(USERS.manager.email, code);
  const hashes = [code, wrong(code)].map((c) =>
    hashCode(KEY, USERS.manager.email, c).toString('hex'),
  );
  const text = JSON.stringify(await rows());
  for (const secret of [code, wrong(code), ...hashes]) assert.ok(!text.includes(secret), secret);
});

test('FR-22: rate-limited verifies (429) are not verifications — 31 tries from one IP count 30', async () => {
  const statuses = [];
  for (let i = 0; i < 31; i++)
    statuses.push((await verify(USERS.admin.email, '000000', '192.0.2.50')).statusCode);
  assert.equal(statuses.at(-1), 429);
  assert.deepEqual(
    (await rows()).map((r) => r.action),
    ['auth.login.failure'],
  );
  // a sign-in (another IP) ends the window: the 29 counted repeats are written before it
  assert.equal((await verify(USERS.admin.email, await codeFor(USERS.admin.email))).statusCode, 200);
  const log = await rows();
  assert.deepEqual(
    log.map((r) => r.action),
    ['auth.login.failure', 'auth.login.failure_repeat', 'auth.login.success'],
  );
  assert.deepEqual(log[1]?.meta, {
    reason: 'no_code',
    repeats: 29,
    firstId: Number(log[0]?.id),
    firstIp: '192.0.2.50',
    ipCount: 1,
  });
  assert.equal(log[1]?.host, '192.0.2.50');
  assert.equal(log[1]?.actor_id, ids.admin);
});

test('FR-22: logout is logged once, with actor and bank, even for 10 concurrent logouts', async () => {
  const token = await h.insertSession(dbs, { id: ids.adminB, bank: h.BANK_B }, clock);
  const out = await Promise.all(
    Array.from({ length: 10 }, () =>
      server.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: { cookie: `__Host-sid=${token}` },
      }),
    ),
  );
  assert.ok(out.some((r) => r.statusCode === 204));
  const logged = (await rows()).filter((r) => r.action === 'auth.logout');
  assert.equal(logged.length, 1);
  assert.equal(logged[0]?.actor_id, ids.adminB);
  assert.equal(logged[0]?.tenant_id, h.BANK_B);
});

test('FR-22: property — any attempt sequence: failure rows + counted repeats = failures, one success per session', async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }), async (rights) => {
      await h.reset(dbs);
      ids = await h.seed(dbs);
      clock += HOUR;
      const code = await codeFor(USERS.trainee.email);
      let ok = 0;
      for (const right of rights) {
        if ((await verify(USERS.trainee.email, right ? code : wrong(code))).statusCode === 200)
          ok++;
      }
      await flushAll();
      const log = await rows();
      const failures = log.filter((r) => r.action === 'auth.login.failure');
      const repeats = log.filter((r) => r.action === 'auth.login.failure_repeat');
      const counted = repeats.reduce((n, r) => n + Number(r.meta.repeats), 0);
      assert.equal(failures.length + counted, rights.length - ok);
      for (const r of repeats) {
        const first = failures.find((f) => Number(f.id) === r.meta.firstId);
        assert.equal(first?.meta.reason, r.meta.reason);
      }
      assert.equal(log.filter((r) => r.action === 'auth.login.success').length, ok);
      assert.equal(await h.countRows(dbs, 'sessions'), ok);
      assert.ok(ok <= 1);
    }),
    { numRuns: 15 },
  );
});
