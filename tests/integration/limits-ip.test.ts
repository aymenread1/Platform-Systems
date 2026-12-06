// T-25 (deferred from the T-03 review; NFR-05, ADR-0007) critical: the per-address limits checked
// BEFORE the session lookup. (1) cookieIp: every request carrying a session token counts; at the
// limit the request is refused (429 + Retry-After) without touching the database. (2)
// badSessionIp: lookups that found no session (random or stale cookies) count; at the limit even a
// valid cookie from that address is refused without a lookup. Proof of «no lookup»: a refused
// request leaves its session's last_seen_at where it was (a lookup would move it to now).
// BVA n / n+1, window edges, other address / same IPv6 /64, cookie-less and malformed cookies.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';
import * as l from './limits-helpers.ts';

const dbs = h.openDbs();
let ids: Record<h.UserKey, string>;
let server: FastifyInstance;
const ME = '/api/v1/me';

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
  l.limitClock.ms += 10 * l.MIN; // every test starts in fresh windows
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

/** A trainee session last seen 5 minutes ago (a lookup would move it to the clock). */
const idleSession = () =>
  h.insertSession(dbs, { id: ids.trainee, bank: h.BANK_A }, a.CLOCK, 0, 5 * h.MIN);
const lastSeen = async (token: string) => (await h.sessionRow(dbs, token))?.last_seen_at.getTime();

test('NFR-05: cookie budget per address — 5 pass, the 6th → 429 Retry-After 60 with no lookup', async () => {
  const token = await idleSession();
  for (let i = 1; i <= 5; i++) {
    assert.equal((await l.call(server, 'GET', ME, { token })).statusCode, 200, `request ${i}`);
  }
  const spare = await idleSession();
  const refused = await l.call(server, 'GET', ME, { token: spare });
  assert.equal(refused.statusCode, 429);
  assert.equal(refused.headers['retry-after'], '60');
  assert.equal(refused.headers['content-type'], 'application/problem+json; charset=utf-8');
  assert.equal(refused.headers['set-cookie'], undefined, 'the cookie is not cleared');
  assert.equal(await lastSeen(spare), a.CLOCK - 5 * h.MIN, 'no session lookup was made');
});

test('NFR-05: cookie budget — no cookie or a malformed one is not counted and still gets 401', async () => {
  const token = await idleSession();
  for (let i = 0; i < 5; i++) await l.call(server, 'GET', ME, { token });
  assert.equal((await l.call(server, 'GET', ME)).statusCode, 401, 'no cookie');
  assert.equal((await l.call(server, 'GET', ME, { token: 'short' })).statusCode, 401, 'malformed');
  assert.equal((await l.call(server, 'GET', ME, { token })).statusCode, 429);
});

test('NFR-05: cookie budget — window edges; another address, and the same IPv6 /64 shares one', async () => {
  const token = await idleSession();
  for (let i = 0; i < 5; i++) await l.call(server, 'GET', ME, { token });
  assert.equal((await l.call(server, 'GET', ME, { token, ip: '198.51.100.2' })).statusCode, 200);
  l.limitClock.ms += l.MIN - 1;
  const last = await l.call(server, 'GET', ME, { token });
  assert.deepEqual([last.statusCode, last.headers['retry-after']], [429, '1'], 'last ms');
  l.limitClock.ms += 1;
  assert.equal((await l.call(server, 'GET', ME, { token })).statusCode, 200, 'next window');
  for (const ip of [
    '2001:db8:1:2::1',
    '2001:db8:1:2::2',
    '2001:db8:1:2:ffff::9',
    '2001:db8:1:2::4',
    '2001:db8:1:2::5',
  ]) {
    assert.equal((await l.call(server, 'GET', ME, { token, ip })).statusCode, 200, ip);
  }
  const v6 = await l.call(server, 'GET', ME, { token, ip: '2001:db8:1:2::3' });
  assert.equal(v6.statusCode, 429, 'the 6th from the same /64');
  const other = await l.call(server, 'GET', ME, { token, ip: '2001:db8:1:3::1' });
  assert.equal(other.statusCode, 200, 'another /64');
});

test('NFR-05: failed lookups — 2 random cookies → 401; then even a valid cookie → 429, no lookup', async () => {
  const valid = await idleSession();
  for (let i = 1; i <= 2; i++) {
    const res = await l.call(server, 'GET', ME, { token: l.randomToken(), ip: '203.0.113.9' });
    assert.equal(res.statusCode, 401, `random ${i}`);
  }
  const refused = await l.call(server, 'GET', ME, { token: valid, ip: '203.0.113.9' });
  assert.deepEqual([refused.statusCode, refused.headers['retry-after']], [429, '60']);
  assert.equal(await lastSeen(valid), a.CLOCK - 5 * h.MIN, 'no session lookup was made');
  const elsewhere = await l.call(server, 'GET', ME, { token: valid, ip: '203.0.113.10' });
  assert.equal(elsewhere.statusCode, 200, 'another address is not affected');
  l.limitClock.ms += l.MIN;
  const later = await l.call(server, 'GET', ME, { token: valid, ip: '203.0.113.9' });
  assert.equal(later.statusCode, 200, 'next window');
});

test('NFR-05: failed lookups — found sessions never count; an expired one does (its lookup failed)', async () => {
  const ip = '203.0.113.20';
  const valid = await h.insertSession(dbs, { id: ids.trainee, bank: h.BANK_A }, a.CLOCK);
  for (let i = 0; i < 2; i++) await l.call(server, 'GET', ME, { token: valid, ip });
  const expired = await h.insertSession(
    dbs,
    { id: ids.admin, bank: h.BANK_A },
    a.CLOCK,
    0,
    31 * h.MIN,
  );
  // Had the two found sessions counted, this would already be refused.
  assert.equal((await l.call(server, 'GET', ME, { token: expired, ip })).statusCode, 401);
  assert.equal((await l.call(server, 'GET', ME, { token: l.randomToken(), ip })).statusCode, 401);
  // A cookie not seen valid in the last minute (the one above was: it is still looked up).
  const unseen = await h.insertSession(dbs, { id: ids.trainee, bank: h.BANK_A }, a.CLOCK);
  const after2 = await l.call(server, 'GET', ME, { token: unseen, ip });
  assert.equal(after2.statusCode, 429, 'two failed lookups (expired + random): budget spent');
});

test('NFR-05: failed lookups behind one NAT — a cookie seen valid in the last minute is still looked up; an unseen one → 429', async () => {
  const ip = '203.0.113.30';
  const valid = await idleSession();
  const unseen = await idleSession();
  assert.equal((await l.call(server, 'GET', ME, { token: valid, ip })).statusCode, 200);
  for (let i = 0; i < 2; i++) {
    const res = await l.call(server, 'GET', ME, { token: l.randomToken(), ip });
    assert.equal(res.statusCode, 401, `random ${i + 1}`);
  }
  assert.equal(
    (await l.call(server, 'GET', ME, { token: valid, ip })).statusCode,
    200,
    'seen valid',
  );
  const refused = await l.call(server, 'GET', ME, { token: unseen, ip });
  assert.deepEqual([refused.statusCode, refused.headers['retry-after']], [429, '60']);
  assert.equal(await lastSeen(unseen), a.CLOCK - 5 * h.MIN, 'no lookup for the unseen cookie');
});
