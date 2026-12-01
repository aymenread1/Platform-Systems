// Quality gate FIX-01 (FR-02, critical): GET /api/v1/session, the app's first call. Signed out is
// an answer (200 { me: null }), not a 401 that the browser logs on the sign-in page; everything
// else is exactly /me: same lookup, same expiry, same stale-cookie clearing, same address limits,
// and the answer opens nothing (a trainee's session still gets 403 on an admin route).
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';
import * as l from './limits-helpers.ts';

const dbs = h.openDbs();
let ids: Record<h.UserKey, string>;
let server: FastifyInstance;
const PROBE = '/api/v1/session';
const CLEAR = '__Host-sid=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax';

before(async () => {
  await h.prepare(dbs);
  server = await l.build(dbs, {
    rateLimits: {
      cookieIp: { limit: 5, windowMs: l.MIN },
      badSessionIp: { limit: 2, windowMs: l.MIN },
    },
  });
});
beforeEach(async () => {
  await h.reset(dbs);
  ids = await h.seed(dbs);
  l.limitClock.ms += 10 * l.MIN;
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const session = (key: h.UserKey, idle = 0) =>
  h.insertSession(dbs, { id: ids[key], bank: h.USERS[key].bank }, a.CLOCK, 0, idle);
const ip = () => `198.51.100.${Math.floor(Math.random() * 250) + 1}`;

const anonymous: Array<[string, Record<string, string>, boolean]> = [
  ['no cookie', {}, false],
  ['other cookies only', { cookie: 'a=1' }, false],
  ['malformed token', { cookie: '__Host-sid=abc' }, true],
  ['injection', { cookie: "__Host-sid=' or 1=1 --" }, true],
];
for (const [label, headers, clears] of anonymous) {
  test(`FR-02: /session signed out (${label}) → 200 { me: null }, no-store`, async () => {
    const res = await server.inject({ method: 'GET', url: PROBE, headers });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { me: null });
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['set-cookie'], clears ? CLEAR : undefined);
  });
}

for (const key of ['trainee', 'manager', 'admin', 'adminB', 'platform'] as const) {
  test(`FR-02: /session for ${key} equals /me (own role and bank only)`, async () => {
    const token = await session(key);
    const probe = await l.call(server, 'GET', PROBE, { token, ip: ip() });
    const me = await l.call(server, 'GET', '/api/v1/me', { token, ip: ip() });
    assert.equal(probe.statusCode, 200);
    assert.deepEqual(probe.json(), { me: me.json() });
    assert.equal(probe.json().me.tenantId, h.USERS[key].bank);
  });
}

test('FR-02: /session cross-bank — a bank B session never answers bank A, whatever the query', async () => {
  const token = await session('adminB');
  const res = await l.call(server, 'GET', `${PROBE}?tenantId=${h.BANK_A}`, { token });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().me.tenantId, h.BANK_B);
  assert.notEqual(res.json().me.tenantId, h.BANK_A);
});

test('FR-02: /session opens nothing — the same trainee cookie still gets 403 on an admin route', async () => {
  const token = await session('trainee');
  assert.equal((await l.call(server, 'GET', PROBE, { token })).json().me.role, 'trainee');
  assert.equal((await l.call(server, 'GET', '/api/v1/admin/users', { token })).statusCode, 403);
});

test('FR-02: /session with a stale (idle 31 min) or ended session → me null, cookie cleared, row gone', async () => {
  const token = await session('trainee', 31 * h.MIN);
  const res = await l.call(server, 'GET', PROBE, { token });
  assert.deepEqual(res.json(), { me: null });
  assert.equal(res.headers['set-cookie'], CLEAR);
  assert.equal(await h.sessionRow(dbs, token), undefined);
});

test('FR-23: /session answers before the privacy notice is acknowledged', async () => {
  await h.reset(dbs);
  ids = await h.seed(dbs, { acked: false });
  const res = await l.call(server, 'GET', PROBE, { token: await session('trainee') });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().me.privacyAcked, false);
});

test('NFR-05: /session counts on the address limits like /me — the 6th cookie → 429', async () => {
  const token = await session('trainee');
  for (let i = 1; i <= 5; i++) {
    assert.equal((await l.call(server, 'GET', PROBE, { token })).statusCode, 200, `request ${i}`);
  }
  const refused = await l.call(server, 'GET', PROBE, { token });
  assert.equal(refused.statusCode, 429);
  assert.equal(refused.headers['retry-after'], '60');
});

test('NFR-05: /session failed lookups count — then even a valid cookie → 429', async () => {
  for (let i = 0; i < 2; i++) {
    const res = await l.call(server, 'GET', PROBE, { token: l.randomToken(), ip: '203.0.113.9' });
    assert.deepEqual(res.json(), { me: null });
  }
  const token = await session('trainee');
  const refused = await l.call(server, 'GET', PROBE, { token, ip: '203.0.113.9' });
  assert.equal(refused.statusCode, 429);
});

test('FR-02: /session is read-only — POST is not a route (404)', async () => {
  const token = await session('trainee');
  assert.equal((await l.call(server, 'POST', PROBE, { token, body: {} })).statusCode, 404);
});
