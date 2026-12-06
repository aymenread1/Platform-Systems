// T-03 / FR-03 (critical): role guard and bank isolation at the API.
// The real endpoints (/me, /auth/logout) plus test-only probe routes guarded like the planned admin,
// report, learner and platform endpoints, exercised by every role (and no session): 5 × 6 cells.
// Cross-bank ids answer 404, never 403, including for any random id (fast-check).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../apps/server/src/app.ts';
import {
  currentSession,
  inTenant,
  loadInTenant,
  requireRole,
  requireSession,
} from '../../apps/server/src/modules/auth/session.ts';
import * as h from './helpers.ts';

const { USERS } = h;
const dbs = h.openDbs();
const clock = Date.parse('2026-12-01T08:00:00.000Z');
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
  server.get('/api/v1/probe/admin', { preHandler: requireRole('bank_admin') }, async () => 'ok');
  server.get(
    '/api/v1/probe/reports',
    { preHandler: requireRole('manager', 'bank_admin') },
    async () => 'ok',
  );
  server.get('/api/v1/probe/learn', { preHandler: requireRole('trainee') }, async () => 'ok');
  server.get(
    '/api/v1/probe/platform',
    { preHandler: requireRole('platform_admin') },
    async () => 'ok',
  );
  server.get<{ Params: { id: string } }>(
    '/api/v1/probe/users/:id',
    { preHandler: requireSession },
    (req) =>
      loadInTenant(req, req.params.id, async (tx, id) => {
        const [u] = await tx`select id, email from users where id = ${id}`;
        return u;
      }),
  );
  server.get('/api/v1/probe/count', { preHandler: requireSession }, (req) =>
    inTenant(req, async (tx) => (await tx`select count(*)::int as n from users`)[0]),
  );
  server.get('/api/v1/probe/unguarded', async (req) => currentSession(req).role);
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
const get = (url: string, token?: string) =>
  server.inject({ method: 'GET', url, headers: token ? { cookie: `__Host-sid=${token}` } : {} });

type Who = 'none' | 'trainee' | 'manager' | 'admin' | 'platform';
const ENDPOINTS: Array<[string, string, Who[]]> = [
  ['GET', '/api/v1/me', ['trainee', 'manager', 'admin', 'platform']],
  ['POST', '/api/v1/auth/logout', ['trainee', 'manager', 'admin', 'platform']],
  ['GET', '/api/v1/probe/admin', ['admin']],
  ['GET', '/api/v1/probe/reports', ['manager', 'admin']],
  ['GET', '/api/v1/probe/learn', ['trainee']],
  ['GET', '/api/v1/probe/platform', ['platform']],
];
const WHO: Who[] = ['none', 'trainee', 'manager', 'admin', 'platform'];

test('FR-03: role × endpoint matrix — 401 without session, 403 for a wrong role, 2xx otherwise', async () => {
  let n = 0;
  for (const [method, url, allowed] of ENDPOINTS) {
    for (const who of WHO) {
      const token = who === 'none' ? undefined : await session(who);
      const res = await server.inject({
        method: method as 'GET' | 'POST',
        url,
        headers: token ? { cookie: `__Host-sid=${token}` } : {},
      });
      const expected =
        who === 'none' ? 401 : allowed.includes(who) ? (method === 'POST' ? 204 : 200) : 403;
      assert.equal(res.statusCode, expected, `${who} ${method} ${url}`);
      if (expected === 403) assert.match(String(res.headers['content-type']), /problem\+json/);
      n++;
    }
  }
  assert.equal(n, 30);
});

test('FR-03: a 403 for the wrong role still keeps the session alive (it is not a logout)', async () => {
  const token = await session('trainee');
  assert.equal((await get('/api/v1/probe/admin', token)).statusCode, 403);
  assert.equal((await get('/api/v1/me', token)).statusCode, 200);
});

test('FR-03: a resource of the own bank loads (200)', async () => {
  const res = await get(`/api/v1/probe/users/${ids.trainee}`, await session('admin'));
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().email, USERS.trainee.email);
});

test('FR-03: another bank resource by its id → 404 with the same body as a missing id', async () => {
  const token = await session('admin');
  const foreign = await get(`/api/v1/probe/users/${ids.adminB}`, token);
  const missing = await get(`/api/v1/probe/users/${randomUUID()}`, token);
  const malformed = await get('/api/v1/probe/users/not-a-uuid', token);
  const injected = await get(`/api/v1/probe/users/${encodeURIComponent("' or 1=1 --")}`, token);
  for (const r of [foreign, missing, malformed, injected]) {
    assert.equal(r.statusCode, 404);
    assert.equal(r.body, missing.body);
  }
});

test('FR-03: every role of bank B gets 404 for every user of bank A', async () => {
  for (const who of ['adminB', 'traineeB'] as const) {
    const token = await session(who);
    for (const key of ['trainee', 'manager', 'admin', 'disabled'] as const) {
      assert.equal((await get(`/api/v1/probe/users/${ids[key]}`, token)).statusCode, 404);
    }
  }
});

test('FR-03: a platform admin (no bank) gets 404 from bank-scoped loads', async () => {
  const token = await session('platform');
  assert.equal((await get(`/api/v1/probe/users/${ids.trainee}`, token)).statusCode, 404);
  assert.equal((await get('/api/v1/probe/count', token)).statusCode, 404);
});

test('FR-03: property — for any id outside bank A, bank A admin gets 404', async () => {
  const token = await session('admin');
  const foreign = [ids.adminB, ids.traineeB, ids.inOffBank, ids.platform];
  await fc.assert(
    fc.asyncProperty(fc.oneof(fc.uuid(), fc.constantFrom(...foreign)), async (id) => {
      assert.equal((await get(`/api/v1/probe/users/${id}`, token)).statusCode, 404);
    }),
    { numRuns: 60 },
  );
});

test('FR-03: the tenant of each query comes from the session — stress, 200 interleaved requests', async () => {
  const a = await session('admin');
  const b = await session('adminB');
  const results = await Promise.all(
    Array.from({ length: 200 }, async (_, i) => {
      const res = await get('/api/v1/probe/count', i % 2 ? b : a);
      return res.json().n === (i % 2 ? 2 : 4);
    }),
  );
  assert.ok(results.every(Boolean));
});

test('FR-03: a route that forgot its guard fails closed with 500, never serving data', async () => {
  const res = await get('/api/v1/probe/unguarded', await session('admin'));
  assert.equal(res.statusCode, 500);
  assert.ok(!res.body.includes('bank_admin'));
});
