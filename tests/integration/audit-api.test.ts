// T-04 / FR-22 (critical): GET /api/v1/platform/audit and the audit() helper used by later tasks.
// Robust worst case 7×7 over the interacting paging inputs (limit × before); keyset paging
// property (fast-check); role matrix (403) and bank users with another bank's filter (403).
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../apps/server/src/app.ts';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import { audit } from '../../apps/server/src/modules/audit/service.ts';
import { inTenant, requireSession } from '../../apps/server/src/modules/auth/session.ts';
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
  // Probes standing in for later tasks' audited actions: inside the bank transaction, or not.
  server.post<{ Body: { target?: string; meta?: Record<string, string>; fail?: boolean } }>(
    '/api/v1/probe/audit',
    { preHandler: requireSession },
    async (req, reply) => {
      const entry = {
        action: 'user.create' as const,
        target: req.body.target,
        meta: req.body.meta,
      };
      const write = async (db: Parameters<typeof audit>[0]) => {
        await audit(db, req, entry);
        if (req.body.fail) throw new Error('action failed after audit');
      };
      if (req.session?.tenantId) await inTenant(req, write);
      else await dbs.db.begin(write);
      return reply.code(204).send();
    },
  );
  server.post(
    '/api/v1/probe/audit-outside-tx',
    { preHandler: requireSession },
    async (req, reply) => {
      await audit(dbs.db, req, { action: 'user.update' });
      return reply.code(204).send();
    },
  );
});
beforeEach(async () => {
  await h.reset(dbs);
  ids = await h.seed(dbs);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const session = (key: h.UserKey) =>
  h.insertSession(dbs, { id: ids[key], bank: USERS[key].bank }, clock);
const cookie = (token: string) => ({ cookie: `__Host-sid=${token}` });
const list = async (query: string, token?: string) =>
  server.inject({
    method: 'GET',
    url: `/api/v1/platform/audit${query}`,
    headers: cookie(token ?? (await session('platform'))),
  });
const rows = () =>
  h.unrestricted(dbs, ['audit_log'], (tx) => tx`select * from audit_log order by id`);

/** n rows alternating banks A, B and none (platform), actions alternating user.create / report.export. */
async function fill(n: number): Promise<void> {
  await h.unrestricted(dbs, ['audit_log'], async (tx) => {
    for (let i = 0; i < n; i++) {
      const tenant = [BANK_A, BANK_B, null][i % 3] ?? null;
      await tx`insert into audit_log (tenant_id, actor_id, action, target)
               values (${tenant}, ${ids.admin}, ${i % 2 ? 'report.export' : 'user.create'}, ${`n:${i}`})`;
    }
  });
}

test('FR-22: only a platform admin may list the log — 401 none, 403 every bank role of A and B', async () => {
  assert.equal(
    (await server.inject({ method: 'GET', url: '/api/v1/platform/audit' })).statusCode,
    401,
  );
  for (const who of ['trainee', 'manager', 'admin', 'adminB', 'traineeB'] as const) {
    const res = await list('', await session(who));
    assert.equal(res.statusCode, 403, who);
    assert.equal(res.json().type, 'about:blank');
  }
  assert.equal((await list('')).statusCode, 200);
});

test('FR-22: a bank admin filtering by their own or another bank still gets 403 (no data)', async () => {
  await fill(6);
  const token = await session('admin');
  for (const bank of [BANK_A, BANK_B]) {
    const res = await list(`?tenant=${bank}`, token);
    assert.equal(res.statusCode, 403);
    assert.ok(!res.body.includes('user.create'));
  }
});

test('FR-22: newest first, with every field, IP as text and nextBefore for the next page', async () => {
  await h.unrestricted(
    dbs,
    ['audit_log'],
    (tx) => tx`insert into audit_log (tenant_id, actor_id, action, target, ip, meta)
    values (${BANK_A}, ${ids.admin}, 'user.create', ${`user:${ids.trainee}`}, '10.1.2.3', '{"source":"form"}')`,
  );
  await fill(2);
  const body = (await list('?limit=2')).json();
  assert.equal(body.items.length, 2);
  assert.equal(body.nextBefore, body.items[1].id);
  const last = (await list(`?before=${body.nextBefore}`)).json();
  assert.deepEqual(Object.keys(last.items[0]).sort(), [
    'action',
    'actorId',
    'at',
    'id',
    'ip',
    'meta',
    'target',
    'tenantId',
  ]);
  assert.equal(last.items[0].ip, '10.1.2.3');
  assert.deepEqual(last.items[0].meta, { source: 'form' });
  assert.equal(last.nextBefore, null);
});

test('FR-22: filters by bank and by action return only matching rows', async () => {
  await fill(30);
  const a = (await list(`?tenant=${BANK_A}&limit=100`)).json().items;
  assert.equal(a.length, 10);
  assert.ok(a.every((r: { tenantId: string }) => r.tenantId === BANK_A));
  const both = (await list(`?tenant=${BANK_B}&action=report.export&limit=100`)).json().items;
  assert.ok(
    both.length > 0 &&
      both.every(
        (r: { tenantId: string; action: string }) =>
          r.tenantId === BANK_B && r.action === 'report.export',
      ),
  );
});

// Robust worst case over limit × before: 7 × 7 = 49 requests against 120 rows.
const LIMITS = ['0', '1', '2', '50', '99', '100', '101'];
const BEFORES = [
  '0',
  '1',
  '2',
  'mid',
  '9223372036854775806',
  '9223372036854775807',
  '9223372036854775808',
];
test('FR-22: robust worst case 7×7 — limit 1–100 and before 1–2^63-1 are valid, the rest 422', async () => {
  await fill(120);
  const ids = (await rows()).map((r) => BigInt(r.id));
  const mid = String(ids[60]);
  const token = await session('platform');
  for (const limit of LIMITS) {
    for (const b of BEFORES) {
      const before = b === 'mid' ? mid : b;
      const res = await list(`?limit=${limit}&before=${before}`, token);
      const ok =
        Number(limit) >= 1 &&
        Number(limit) <= 100 &&
        BigInt(before) >= 1n &&
        BigInt(before) <= 2n ** 63n - 1n;
      assert.equal(res.statusCode, ok ? 200 : 422, `limit=${limit} before=${before}`);
      if (!ok) continue;
      const expected = Math.min(Number(limit), ids.filter((id) => id < BigInt(before)).length);
      assert.equal(res.json().items.length, expected, `limit=${limit} before=${before}`);
    }
  }
});

const INVALID: Array<[string, string]> = [
  ['limit with a leading zero', '?limit=050'],
  ['non-numeric limit', '?limit=ten'],
  ['negative before', '?before=-5'],
  ['malformed bank id', '?tenant=not-a-uuid'],
  ['unknown action', '?action=user.delete'],
  ['injection in action', `?action=${encodeURIComponent("user.create' or 1=1 --")}`],
  ['repeated limit', '?limit=1&limit=2'],
  ['unknown parameter', '?actor=x'],
];
for (const [label, query] of INVALID) {
  test(`FR-22: ${label} → 422 problem`, async () => {
    const res = await list(query);
    assert.equal(res.statusCode, 422);
    assert.match(String(res.headers['content-type']), /problem\+json/);
  });
}

test('FR-22: property — following nextBefore pages through every row once, newest first', async () => {
  await fill(37);
  const all = (await rows()).map((r) => String(r.id)).reverse();
  const token = await session('platform');
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 40 }), async (limit) => {
      const seen: string[] = [];
      let before = '';
      for (;;) {
        const body = (
          await list(`?limit=${limit}${before ? `&before=${before}` : ''}`, token)
        ).json();
        seen.push(...body.items.map((i: { id: string }) => i.id));
        if (!body.nextBefore) break;
        before = body.nextBefore;
      }
      assert.deepEqual(seen, all);
    }),
    { numRuns: 25 },
  );
});

test('FR-22: audit() writes the bank, the session actor and the client IP for a bank user', async () => {
  const res = await server.inject({
    method: 'POST',
    url: '/api/v1/probe/audit',
    headers: cookie(await session('admin')),
    payload: { target: `user:${ids.trainee}`, meta: { source: 'form' } },
  });
  assert.equal(res.statusCode, 204);
  const [r] = await rows();
  assert.equal(r?.tenant_id, BANK_A);
  assert.equal(r?.actor_id, ids.admin);
  assert.equal(r?.target, `user:${ids.trainee}`);
  assert.equal(r?.ip, '127.0.0.1');
  assert.deepEqual(r?.meta, { source: 'form' });
});

test('FR-22: audit() for a platform admin writes a no-bank row through the database function', async () => {
  const res = await server.inject({
    method: 'POST',
    url: '/api/v1/probe/audit',
    headers: cookie(await session('platform')),
    payload: {},
  });
  assert.equal(res.statusCode, 204);
  const [r] = await rows();
  assert.equal(r?.tenant_id, null);
  assert.equal(r?.actor_id, ids.platform);
});

test('FR-22: audit() rolls back with the action it records', async () => {
  for (const who of ['admin', 'platform'] as const) {
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/probe/audit',
      headers: cookie(await session(who)),
      payload: { fail: true },
    });
    assert.equal(res.statusCode, 500);
  }
  assert.equal((await rows()).length, 0);
});

test('FR-22: audit() refuses personal data in meta and malformed targets before writing', async () => {
  const token = await session('admin');
  for (const payload of [
    { meta: { email: 'x' } },
    { meta: { note: 'someone@bank.sa' } },
    { meta: { who: 'محمد' } },
    { target: 'user:a b' },
  ]) {
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/probe/audit',
      headers: cookie(token),
      payload,
    });
    assert.equal(res.statusCode, 500, JSON.stringify(payload));
  }
  assert.equal((await rows()).length, 0);
});

// 005 (T-04 review): the bank comes from the session, not from the caller's transaction.
test('FR-22: audit() outside a bank transaction still records the session bank and actor', async () => {
  const res = await server.inject({
    method: 'POST',
    url: '/api/v1/probe/audit-outside-tx',
    headers: cookie(await session('admin')),
  });
  assert.equal(res.statusCode, 204);
  const [r] = await rows();
  assert.deepEqual([r?.tenant_id, r?.actor_id, r?.action], [BANK_A, ids.admin, 'user.update']);
});

test('FR-22: a bank transaction cannot write a row for another bank directly (no privilege)', async () => {
  await assert.rejects(
    withTenant(
      dbs.db,
      BANK_B,
      (tx) =>
        tx`insert into audit_log (tenant_id, actor_id, action) values (${BANK_A}, ${ids.admin}, 'user.create')`,
    ),
    /permission denied/,
  );
});

test('FR-22: stress — 200 concurrent audited requests from two banks and the platform', async () => {
  const tokens = [await session('admin'), await session('adminB'), await session('platform')];
  const res = await Promise.all(
    Array.from({ length: 200 }, (_, i) =>
      server.inject({
        method: 'POST',
        url: '/api/v1/probe/audit',
        headers: cookie(tokens[i % 3] ?? ''),
        payload: { target: `n:${i}` },
      }),
    ),
  );
  assert.ok(res.every((r) => r.statusCode === 204));
  const log = await rows();
  assert.equal(log.length, 200);
  for (const r of log) {
    const i = Number(String(r.target).slice(2));
    assert.equal(r.tenant_id, [BANK_A, BANK_B, null][i % 3]);
    assert.equal(r.actor_id, [ids.admin, ids.adminB, ids.platform][i % 3]);
  }
});
