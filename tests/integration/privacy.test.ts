// T-05 / FR-23 (critical): privacy notice acknowledgement and the server-side gate.
// Decision table who × acknowledged × endpoint; worst case version (5 values) × role × prior
// acknowledgement; version BVA; idempotency and 10 concurrent acks; cross-bank; property; stress.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { PRIVACY_ACK_REQUIRED, PRIVACY_VERSION } from '@beh/shared';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../apps/server/src/app.ts';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import { requireRole } from '../../apps/server/src/modules/auth/session.ts';
import * as h from './helpers.ts';

const { USERS, BANK_A, BANK_B } = h;
const dbs = h.openDbs();
const clock = Date.now();
let ids: Record<h.UserKey, string>;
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
  server.get('/api/v1/probe/learn', { preHandler: requireRole('trainee') }, async () => 'ok');
  server.get(
    '/api/v1/probe/reports',
    { preHandler: requireRole('manager', 'bank_admin') },
    async () => 'ok',
  );
  // Simulates a session that was looked up and then ended (logout in another tab) before the ack.
  server.addHook('onRequest', async (req) => {
    if (req.headers['x-test-vanished'] !== '1') return;
    const s = { userId: ids.trainee, tenantId: BANK_A, role: 'trainee' as const, branchId: null };
    req.session = { ...s, id: randomBytes(32), privacyAcked: false };
  });
});
beforeEach(async () => {
  await h.reset(dbs);
  ids = await h.seed(dbs, { acked: false });
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const session = (key: h.UserKey) =>
  h.insertSession(dbs, { id: ids[key], bank: USERS[key].bank }, clock);
type Method = 'GET' | 'POST';
const call = (method: Method, url: string, token?: string, payload?: unknown) =>
  server.inject({
    method,
    url,
    headers: token ? { cookie: `__Host-sid=${token}` } : {},
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
const ack = (token: string, payload: unknown = { version: PRIVACY_VERSION }) =>
  call('POST', '/api/v1/me/privacy-ack', token, payload);
const acks = () =>
  h.unrestricted(dbs, ['privacy_acks'], (tx) => tx`select * from privacy_acks order by acked_at`);
const ackAudit = () =>
  h.unrestricted(
    dbs,
    ['audit_log'],
    (tx) => tx`select * from audit_log where action = 'privacy.ack'`,
  );

type Who = 'none' | 'trainee' | 'manager' | 'admin' | 'platform';
const ENDPOINTS: Array<[Method, string, Who[], number]> = [
  ['GET', '/api/v1/me', ['trainee', 'manager', 'admin', 'platform'], 200],
  ['POST', '/api/v1/me/privacy-ack', ['trainee', 'manager', 'admin', 'platform'], 204],
  ['GET', '/api/v1/probe/learn', ['trainee'], 200],
  ['GET', '/api/v1/probe/reports', ['manager', 'admin'], 200],
  ['GET', '/api/v1/platform/audit', ['platform'], 200],
  ['POST', '/api/v1/auth/logout', ['trainee', 'manager', 'admin', 'platform'], 204],
];
const EXEMPT = new Set(['/api/v1/me', '/api/v1/me/privacy-ack', '/api/v1/auth/logout']);
const WHO: Who[] = ['none', 'trainee', 'manager', 'admin', 'platform'];

test('FR-23: decision table who × acknowledged × endpoint (5 × 2 × 6 = 60 cells)', async () => {
  let n = 0;
  for (const acked of [false, true]) {
    for (const [method, url, allowed, okStatus] of ENDPOINTS) {
      // Fresh users per block: the privacy-ack column itself acknowledges.
      await h.reset(dbs);
      ids = await h.seed(dbs, { acked: false });
      for (const who of WHO) {
        const token = who === 'none' ? undefined : await session(who);
        if (token && acked) assert.equal((await ack(token)).statusCode, 204);
        const payload = url.endsWith('privacy-ack') ? { version: PRIVACY_VERSION } : undefined;
        const res = await call(method, url, token, payload);
        let expected = okStatus;
        let type = 'about:blank';
        if (who === 'none') expected = 401;
        else if (!acked && !EXEMPT.has(url)) [expected, type] = [403, PRIVACY_ACK_REQUIRED];
        else if (!allowed.includes(who)) expected = 403;
        const cell = `${who} acked=${acked} ${method} ${url}`;
        assert.equal(res.statusCode, expected, cell);
        if (expected === 403) assert.equal(res.json().type, type, cell);
        n++;
      }
    }
  }
  assert.equal(n, 60);
});

test('FR-23: /me reports privacyAcked false until the acknowledgement, then true', async () => {
  const token = await session('trainee');
  assert.equal((await call('GET', '/api/v1/me', token)).json().privacyAcked, false);
  assert.equal((await ack(token)).statusCode, 204);
  assert.deepEqual((await call('GET', '/api/v1/me', token)).json(), {
    role: 'trainee',
    tenantId: BANK_A,
    privacyAcked: true,
  });
  assert.equal((await call('GET', '/api/v1/probe/learn', token)).statusCode, 200);
});

const VERSIONS: Array<[string, unknown, number]> = [
  ['-1', { version: -1 }, 422],
  ['0 (min-)', { version: 0 }, 422],
  ['1 (current)', { version: 1 }, 204],
  ['2 (max+)', { version: 2 }, 422],
  ['1.5 (non-integer)', { version: 1.5 }, 422],
  ['"1" (string)', { version: '1' }, 422],
  ['null', { version: null }, 422],
  ['missing', {}, 422],
  ['extra userId', { version: 1, userId: '00000000-0000-0000-0000-000000000000' }, 422],
  ['injection', { version: '1; delete from privacy_acks' }, 422],
];
for (const [label, payload, status] of VERSIONS) {
  test(`FR-23: version ${label} → ${status}`, async () => {
    const res = await ack(await session('manager'), payload);
    assert.equal(res.statusCode, status);
    assert.equal((await acks()).length, status === 204 ? 1 : 0);
  });
}

test('FR-23: worst case version {-1,0,1,2,3} × 4 roles × prior ack — recorded iff version is current', async () => {
  for (const prior of [false, true]) {
    for (const who of ['trainee', 'manager', 'admin', 'platform'] as const) {
      for (const version of [-1, 0, 1, 2, 3]) {
        await h.reset(dbs);
        ids = await h.seed(dbs, { acked: false });
        const token = await session(who);
        if (prior) await ack(token);
        const res = await ack(token, { version });
        const cell = `${who} prior=${prior} v=${version}`;
        assert.equal(res.statusCode, version === PRIVACY_VERSION ? 204 : 422, cell);
        assert.equal((await acks()).length, prior || version === PRIVACY_VERSION ? 1 : 0, cell);
        assert.equal((await ackAudit()).length, prior || version === PRIVACY_VERSION ? 1 : 0, cell);
      }
    }
  }
});

test('FR-23: idempotent — acknowledging twice keeps one row and one audit entry', async () => {
  const token = await session('admin');
  assert.equal((await ack(token)).statusCode, 204);
  assert.equal((await ack(token)).statusCode, 204);
  assert.equal((await acks()).length, 1);
  const [a] = await ackAudit();
  assert.equal(a?.actor_id, ids.admin);
  assert.deepEqual(a?.meta, { version: PRIVACY_VERSION });
});

test('FR-23: 10 concurrent acknowledgements of one user → exactly 1 row and 1 audit entry', async () => {
  const token = await session('trainee');
  const res = await Promise.all(Array.from({ length: 10 }, () => ack(token)));
  assert.ok(res.every((r) => r.statusCode === 204));
  assert.equal((await acks()).length, 1);
  assert.equal((await ackAudit()).length, 1);
});

test('FR-23: the row is always for the session user and bank; other users and bank B are untouched', async () => {
  await ack(await session('trainee'));
  const [row, ...rest] = await acks();
  assert.equal(rest.length, 0);
  assert.equal(row?.user_id, ids.trainee);
  assert.equal(row?.tenant_id, BANK_A);
  assert.equal(
    (await call('GET', '/api/v1/probe/learn', await session('traineeB'))).json().type,
    PRIVACY_ACK_REQUIRED,
  );
  const seen = await withTenant(dbs.db, BANK_B, (tx) => tx`select * from privacy_acks`);
  assert.equal(seen.length, 0, 'bank B cannot read bank A acknowledgements');
  const own = await withTenant(dbs.db, BANK_A, (tx) => tx`select user_id from privacy_acks`);
  assert.deepEqual(
    own.map((r) => r.user_id),
    [ids.trainee],
  );
});

test('FR-23: a platform admin acknowledges with no bank and is then let through', async () => {
  const token = await session('platform');
  assert.equal((await call('GET', '/api/v1/platform/audit', token)).statusCode, 403);
  await ack(token);
  const [row] = await acks();
  assert.equal(row?.tenant_id, null);
  assert.equal((await call('GET', '/api/v1/platform/audit', token)).statusCode, 200);
});

test('FR-23: a session that ended before the ack → 401 and nothing recorded', async () => {
  const res = await server.inject({
    method: 'POST',
    url: '/api/v1/me/privacy-ack',
    headers: { 'x-test-vanished': '1' },
    payload: { version: PRIVACY_VERSION },
  });
  assert.equal(res.statusCode, 401);
  assert.equal((await acks()).length, 0);
});

test('FR-23: the app role cannot write privacy_acks directly, even with forged settings', async () => {
  const token = await session('trainee');
  for (const forged of [false, true]) {
    await assert.rejects(
      withTenant(dbs.db, BANK_A, async (tx) => {
        if (forged) {
          await tx`select set_config('app.session_id', ${h.sha256(token).toString('hex')}, true),
                          set_config('app.session_user', ${ids.trainee}, true)`;
        }
        return tx`insert into privacy_acks (user_id, tenant_id, version) values (${ids.trainee}, ${BANK_A}, 1)`;
      }),
      /permission denied/,
    );
  }
  for (const sql of ['update privacy_acks set version = 2', 'delete from privacy_acks']) {
    await assert.rejects(
      withTenant(dbs.db, BANK_A, (tx) => tx.unsafe(sql)),
      /permission denied/,
    );
  }
});

test('FR-23: property — the gate is open exactly for the users who sent the current version', async () => {
  const keys = ['trainee', 'manager', 'admin', 'adminB', 'traineeB'] as const;
  const plan = fc.array(
    fc.record({ who: fc.constantFrom(...keys), version: fc.integer({ min: -2, max: 3 }) }),
    {
      maxLength: 8,
    },
  );
  await fc.assert(
    fc.asyncProperty(plan, async (steps) => {
      await h.reset(dbs);
      ids = await h.seed(dbs, { acked: false });
      const tokens = Object.fromEntries(
        await Promise.all(keys.map(async (k) => [k, await session(k)] as const)),
      );
      for (const s of steps) await ack(tokens[s.who] ?? '', { version: s.version });
      const ackedBy = new Set(steps.filter((s) => s.version === PRIVACY_VERSION).map((s) => s.who));
      for (const k of keys) {
        const res = await call('GET', '/api/v1/me', tokens[k]);
        assert.equal(res.json().privacyAcked, ackedBy.has(k), k);
      }
      assert.equal((await acks()).length, ackedBy.size);
    }),
    { numRuns: 15 },
  );
});

test('FR-23: stress — 200 concurrent guarded requests, half acknowledged, each gated correctly', async () => {
  const open = await session('admin');
  const closed = await session('manager');
  await ack(open);
  const res = await Promise.all(
    Array.from({ length: 200 }, (_, i) =>
      call('GET', '/api/v1/probe/reports', i % 2 ? closed : open),
    ),
  );
  res.forEach((r, i) => {
    assert.equal(r.statusCode, i % 2 ? 403 : 200);
    if (i % 2) assert.equal(r.json().type, PRIVACY_ACK_REQUIRED);
  });
});
