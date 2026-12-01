// T-25 (NFR-05, ADR-0007) critical: per-user write budgets and the per-route limits, after the role
// check. Decision table: every state-changing route of a trainee counts on learnWrite and every
// one of a manager / bank admin / platform admin on adminWrite (a budget of 0 refuses all of them
// with 429 before any validation), while reads never count. BVA n / n+1 and window edges for
// learnWrite, userSearch (GET /admin/users) and importUpload (per admin, an hour). Budgets are per
// user: another user, or another bank, is unaffected; a refused request reaches no route code.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { PRIVACY_VERSION } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';
import * as l from './limits-helpers.ts';

const dbs = h.openDbs();
let ids: Record<h.UserKey, string>;
const X = randomUUID();

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
});
beforeEach(async () => {
  await h.reset(dbs);
  ids = await h.seed(dbs);
  l.limitClock.ms += 10 * l.MIN;
});
after(async () => {
  await h.reset(dbs);
  await dbs.db.end();
  await dbs.owner.end();
});

const token = (k: h.UserKey) => a.seeded(dbs, ids, k);
type Route = ['POST' | 'PUT' | 'DELETE', string];

const LEARN_WRITES: Route[] = [
  ['POST', `/api/v1/learn/units/${X}/quiz-attempts`],
  ['POST', `/api/v1/learn/scenarios/${X}/runs`],
  ['POST', `/api/v1/learn/scenarios/${X}/runs/${X}/steps/${X}/check`],
  ['POST', `/api/v1/learn/scenarios/${X}/attempts`],
  ['POST', '/api/v1/learn/placement/attempts'],
  ['PUT', `/api/v1/learn/vocab/${X}`],
  ['POST', '/api/v1/learn/final/start'],
  ['POST', `/api/v1/learn/final/${X}/submit`],
  ['POST', '/api/v1/me/privacy-ack'],
];
const LEARN_READS = [
  '/api/v1/learn/home',
  '/api/v1/learn/units',
  '/api/v1/learn/vocab',
  '/api/v1/me',
];
const BANK_ADMIN_WRITES: Route[] = [
  ['POST', '/api/v1/admin/users'],
  ['PUT', `/api/v1/admin/users/${X}`],
  ['POST', `/api/v1/admin/users/${X}/disable`],
  ['POST', `/api/v1/admin/users/${X}/enable`],
  ['DELETE', `/api/v1/admin/users/${X}`],
  ['POST', '/api/v1/admin/branches'],
  ['PUT', `/api/v1/admin/branches/${X}`],
  ['POST', `/api/v1/admin/branches/${X}/archive`],
  ['PUT', `/api/v1/admin/branches/${X}/managers`],
  ['POST', '/api/v1/admin/imports'],
  ['POST', `/api/v1/admin/imports/${X}/commit`],
  ['POST', `/api/v1/admin/users/${X}/final-reset`],
  ['POST', `/api/v1/admin/certificates/${X}/revoke`],
];
const PLATFORM_WRITES: Route[] = [
  ['POST', '/api/v1/platform/tenants'],
  ['PUT', `/api/v1/platform/tenants/${X}`],
  ['POST', '/api/v1/platform/content/unit'],
  ['PUT', `/api/v1/platform/content/unit/${X}`],
  ['DELETE', `/api/v1/platform/content/unit/${X}`],
  ['POST', '/api/v1/platform/content/publish'],
];

test('NFR-05 decision table: a write budget of 0 refuses every write of that role, never a read', async () => {
  const zero = { limit: 0, windowMs: l.MIN };
  const learnOff = await l.build(dbs, { rateLimits: { ...h.UNLIMITED, learnWrite: zero } });
  const adminOff = await l.build(dbs, { rateLimits: { ...h.UNLIMITED, adminWrite: zero } });
  const t = await token('trainee');
  const admin = await token('admin');
  const platform = await token('platform');
  const status = async (s: FastifyInstance, [m, url]: Route, tk: string) =>
    (await l.call(s, m, url, { token: tk, body: {} })).statusCode;
  for (const r of LEARN_WRITES) {
    assert.equal(await status(learnOff, r, t), 429, `trainee ${r.join(' ')}`);
    assert.notEqual(await status(adminOff, r, t), 429, `trainee on adminWrite 0: ${r[1]}`);
  }
  for (const url of LEARN_READS) {
    assert.equal((await l.call(learnOff, 'GET', url, { token: t })).statusCode, 200, url);
  }
  for (const [r, tk] of [
    ...BANK_ADMIN_WRITES.map((x) => [x, admin] as const),
    ...PLATFORM_WRITES.map((x) => [x, platform] as const),
  ]) {
    assert.equal(await status(adminOff, r, tk), 429, `admin ${r.join(' ')}`);
    assert.notEqual(await status(learnOff, r, tk), 429, `admin on learnWrite 0: ${r[1]}`);
  }
  const forbidden = await l.call(adminOff, 'POST', '/api/v1/admin/users', { token: t, body: {} });
  assert.equal(forbidden.statusCode, 403, 'the role check comes first: a trainee is not counted');
  await Promise.all([learnOff.close(), adminOff.close()]);
});

test('NFR-05: learnWrite BVA — 3 writes pass, the 4th → 429 Retry-After; other users and next window pass', async () => {
  const s = await l.build(dbs, { rateLimits: { learnWrite: { limit: 3, windowMs: l.MIN } } });
  const [t, other] = [await token('trainee'), await token('traineeB')];
  const ack = (tk: string) =>
    l.call(s, 'POST', '/api/v1/me/privacy-ack', { token: tk, body: { version: PRIVACY_VERSION } });
  for (let i = 1; i <= 3; i++) assert.equal((await ack(t)).statusCode, 204, `write ${i}`);
  const refused = await ack(t);
  assert.deepEqual([refused.statusCode, refused.headers['retry-after']], [429, '60']);
  assert.equal((await ack(other)).statusCode, 204, 'another user (another bank)');
  assert.equal((await l.call(s, 'GET', '/api/v1/me', { token: t })).statusCode, 200, 'reads pass');
  l.limitClock.ms += l.MIN - 1;
  assert.equal((await ack(t)).headers['retry-after'], '1', 'last ms of the window');
  l.limitClock.ms += 1;
  assert.equal((await ack(t)).statusCode, 204, 'next window');
  await s.close();
});

test('NFR-05: userSearch BVA — 2 list/search calls pass, the 3rd → 429; one user only; a single user read is not counted', async () => {
  const s = await l.build(dbs, { rateLimits: { userSearch: { limit: 2, windowMs: l.MIN } } });
  const [admin, adminB] = [await token('admin'), await token('adminB')];
  const list = (tk: string, q = '') => l.call(s, 'GET', `/api/v1/admin/users${q}`, { token: tk });
  assert.equal((await list(admin)).statusCode, 200);
  assert.equal((await list(admin, '?q=a')).statusCode, 200);
  const refused = await list(admin, '?q=ab');
  assert.deepEqual([refused.statusCode, refused.headers['retry-after']], [429, '60']);
  const one = await l.call(s, 'GET', `/api/v1/admin/users/${ids.trainee}`, { token: admin });
  assert.equal(one.statusCode, 200, 'reading one user is not a search');
  assert.equal((await list(adminB)).statusCode, 200, 'another admin');
  await s.close();
});

test('NFR-05: importUpload BVA — 1 upload an hour per admin: even a refused file counts; the 2nd → 429 Retry-After 3600', async () => {
  const s = await l.build(dbs, {
    rateLimits: { importUpload: { limit: 1, windowMs: 60 * l.MIN } },
  });
  const [admin, adminB] = [await token('admin'), await token('adminB')];
  const upload = (tk: string) =>
    l.call(s, 'POST', '/api/v1/admin/imports', { token: tk, body: {} });
  assert.notEqual((await upload(admin)).statusCode, 429, 'first (not multipart → refused file)');
  const refused = await upload(admin);
  assert.deepEqual([refused.statusCode, refused.headers['retry-after']], [429, '3600']);
  assert.notEqual((await upload(adminB)).statusCode, 429, 'another admin, another bank');
  l.limitClock.ms += 60 * l.MIN;
  assert.notEqual((await upload(admin)).statusCode, 429, 'next hour');
  await s.close();
});
