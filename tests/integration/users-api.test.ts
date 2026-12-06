// T-14 / FR-06 (critical): users of the bank admin's own bank — create, read, edit, disable,
// enable, list. Robust BVA on full_name (1/2/3/99/100/101), employee_no (0/1/2/29/30/31) and email
// (5/6/254/255), the branch rule (trainee needs an active branch of this bank), no privilege
// escalation (platform_admin, tenantId), one generic 409 for any taken email, search with LIKE
// metacharacters and injection, filters and paging, other bank's user → 404 (same body as unknown),
// every endpoint × role (401/403), sessions ended on disable, audit rows.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { EMAIL_TAKEN } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
const URL = '/api/v1/admin/users';
let ids: Record<h.UserKey, string>;
let server: FastifyInstance;
let admin: string;
let branch: string;

before(async () => {
  await h.prepare(dbs);
  server = await a.buildServer(dbs);
});
beforeEach(async () => {
  await h.reset(dbs);
  ids = await h.seed(dbs);
  admin = await a.seeded(dbs, ids, 'admin');
  const [b] = await withTenant(dbs.owner, h.BANK_A, (tx) => tx`select id from branches limit 1`);
  branch = String(b?.id);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const create = (over: Record<string, unknown> = {}, token = admin) =>
  a.call(server, 'POST', URL, token, a.userBody({ branchId: branch, ...over }));
const put = (id: string, over: Record<string, unknown> = {}) =>
  a.call(server, 'PUT', `${URL}/${id}`, admin, a.userBody({ branchId: branch, ...over }));

test('FR-06: create → 201, read, edit, disable, enable; each change audited with the user id', async () => {
  const res = await create({ email: 'Sara@Bank-A.sa', employeeNo: ' E-1001 ' });
  assert.equal(res.statusCode, 201);
  const u = res.json();
  assert.deepEqual(
    { ...u, id: undefined },
    {
      id: undefined,
      fullName: 'سارة أحمد',
      email: 'sara@bank-a.sa',
      role: 'trainee',
      branchId: branch,
      branchName: 'الفرع',
      employeeNo: 'E-1001',
      active: true,
    },
  );
  assert.deepEqual((await a.call(server, 'GET', `${URL}/${u.id}`, admin)).json(), u);
  const edited = await put(u.id, { email: u.email, role: 'manager', branchId: null });
  assert.equal(edited.statusCode, 200);
  assert.deepEqual([edited.json().role, edited.json().branchId], ['manager', null]);
  const off = await a.call(server, 'POST', `${URL}/${u.id}/disable`, admin);
  assert.equal(off.json().active, false);
  const on = await a.call(server, 'POST', `${URL}/${u.id}/enable`, admin);
  assert.equal(on.json().active, true);
  for (const action of ['user.create', 'user.update', 'user.disable', 'user.enable']) {
    const rows = await a.auditRows(dbs, action);
    assert.equal(rows.length, 1, action);
    assert.equal(rows[0]?.target, `user:${u.id}`);
    assert.equal(rows[0]?.tenant_id, h.BANK_A);
    assert.doesNotMatch(JSON.stringify(rows[0]?.meta), /sara|@/i, 'no personal data in meta');
  }
});

test('FR-06: robust BVA — full name, employee number and email lengths', async () => {
  for (const len of [1, 2, 3, 99, 100, 101]) {
    const res = await create({ fullName: 'س'.repeat(len) });
    assert.equal(res.statusCode, len >= 2 && len <= 100 ? 201 : 422, `fullName ${len}`);
  }
  for (const len of [0, 1, 2, 29, 30, 31]) {
    const res = await create({ employeeNo: 'E'.repeat(len) });
    assert.equal(res.statusCode, len >= 1 && len <= 30 ? 201 : 422, `employeeNo ${len}`);
  }
  for (const len of [5, 6, 254, 255]) {
    const local = 'a'.repeat(Math.min(64, Math.max(1, len - 5)));
    const domain = `${'d'.repeat(Math.max(1, len - local.length - 4))}.sa`;
    const email = `${local}@${domain}`.slice(0, len);
    const res = await create({ email });
    assert.equal(res.statusCode, len >= 6 && len <= 254 ? 201 : 422, `email ${len}`);
  }
});

test('FR-06: role and branch rules; platform_admin and tenantId cannot be given (422)', async () => {
  const cases: Array<[string, Record<string, unknown>, number]> = [
    ['trainee without branch', { role: 'trainee', branchId: null }, 422],
    ['manager without branch', { role: 'manager', branchId: null }, 201],
    ['bank_admin without branch', { role: 'bank_admin', branchId: null }, 201],
    ['platform_admin', { role: 'platform_admin', branchId: null }, 422],
    ['unknown role', { role: 'root' }, 422],
    ['tenantId in body', { tenantId: h.BANK_B }, 422],
    ['active in body', { active: true }, 422],
    ['unknown branch', { branchId: randomUUID() }, 422],
    ['malformed branch', { branchId: 'x' }, 422],
  ];
  const [foreign] = await withTenant(
    dbs.owner,
    h.BANK_B,
    (tx) => tx`select id from branches limit 1`,
  );
  cases.push(['branch of bank B', { branchId: String(foreign?.id) }, 422]);
  for (const [name, over, code] of cases) {
    assert.equal((await create(over)).statusCode, code, name);
  }
  const [count] = await h.unrestricted(
    dbs,
    ['users'],
    (tx) => tx`select count(*) filter (where role = 'platform_admin')::int as p,
                      count(*) filter (where tenant_id = ${h.BANK_B})::int as b from users`,
  );
  assert.deepEqual({ ...count }, { p: 1, b: 2 }, 'no platform admin made, nothing in bank B');
  const promote = await put(ids.trainee, { email: h.USERS.trainee.email, role: 'platform_admin' });
  assert.equal(promote.statusCode, 422);
});

test('FR-06: a taken email → one generic 409, whether this bank, another bank or the platform', async () => {
  const bodies = [];
  for (const email of [h.USERS.manager.email, h.USERS.traineeB.email, h.USERS.platform.email]) {
    const res = await create({ email: email.toUpperCase() });
    assert.equal(res.statusCode, 409);
    bodies.push(res.body);
  }
  const mine = (await create()).json();
  bodies.push((await put(mine.id, { email: h.USERS.adminB.email })).body);
  assert.equal(new Set(bodies).size, 1);
  assert.equal(JSON.parse(bodies[0] ?? '{}').type, EMAIL_TAKEN);
  assert.doesNotMatch(bodies[0] ?? '', /bank|tenant|b-/i);
});

test('FR-06: list — search name/email/employee no, LIKE metacharacters literal, filters, paging', async () => {
  await create({ fullName: 'نورة 100%', email: 'noura@x.sa', employeeNo: 'A_1' });
  await create({
    fullName: 'Ali Hassan',
    email: 'ali@x.sa',
    employeeNo: 'B-2',
    role: 'manager',
    branchId: null,
  });
  const q = async (qs: string) => (await a.call(server, 'GET', `${URL}?${qs}`, admin)).json();
  const emails = async (qs: string) =>
    (await q(qs)).items.map((u: { email: string }) => u.email).sort();
  assert.deepEqual(await emails('q=ali'), ['ali@x.sa']);
  assert.deepEqual(await emails('q=NOURA%40'), ['noura@x.sa']);
  assert.deepEqual(await emails('q=b-2'), ['ali@x.sa']);
  assert.deepEqual(await emails('q=%25'), ['noura@x.sa'], '% is literal');
  assert.deepEqual(await emails('q=_'), ['noura@x.sa'], '_ is literal');
  assert.deepEqual(await emails(`q=${encodeURIComponent("' or 1=1 --")}`), []);
  assert.deepEqual(await emails('role=manager'), ['ali@x.sa', h.USERS.manager.email].sort());
  assert.deepEqual(await emails('active=false'), [h.USERS.disabled.email]);
  assert.deepEqual(await emails(`branch=${branch}&role=trainee&active=true`), [
    'noura@x.sa',
    h.USERS.trainee.email,
  ]);
  const all = await q('limit=2');
  assert.deepEqual([all.items.length, all.total, all.limit, all.offset], [2, 6, 2, 0]);
  assert.deepEqual(all.seats, { used: 2, limit: 100 });
  assert.equal((await q('limit=2&offset=4')).items.length, 2);
  assert.equal((await q('offset=100')).items.length, 0);
  assert.ok(!(await emails('')).includes(h.USERS.adminB.email), 'never another bank');
  for (const bad of [
    'limit=0',
    'limit=101',
    'offset=-1',
    'offset=100001',
    'role=platform_admin',
    'active=yes',
    'branch=x',
    `q=${'a'.repeat(101)}`,
    'tenant=1',
  ]) {
    assert.equal((await a.call(server, 'GET', `${URL}?${bad}`, admin)).statusCode, 422, bad);
  }
  for (const ok of ['limit=1', 'limit=100', 'offset=0', 'offset=100000', `q=${'a'.repeat(100)}`]) {
    assert.equal((await a.call(server, 'GET', `${URL}?${ok}`, admin)).statusCode, 200, ok);
  }
});

test('FR-06: another bank’s user by id → 404 with the unknown-id body; nothing changed there', async () => {
  const valid = a.userBody({ branchId: null, role: 'manager' });
  const calls: Array<['GET' | 'POST' | 'PUT', (id: string) => string, unknown]> = [
    ['GET', (id) => `${URL}/${id}`, undefined],
    ['PUT', (id) => `${URL}/${id}`, valid],
    ['POST', (id) => `${URL}/${id}/disable`, undefined],
    ['POST', (id) => `${URL}/${id}/enable`, undefined],
  ];
  for (const [method, url, payload] of calls) {
    for (const foreign of [ids.traineeB, ids.adminB, ids.platform]) {
      const f = await a.call(server, method, url(foreign), admin, payload);
      const u = await a.call(server, method, url(randomUUID()), admin, payload);
      const m = await a.call(server, method, url('%27--'), admin, payload);
      for (const r of [f, u, m]) assert.equal(r.statusCode, 404, `${method} ${url('x')}`);
      assert.equal(f.body, u.body);
    }
  }
  const [b] = await withTenant(
    dbs.owner,
    h.BANK_B,
    (tx) => tx`select count(*)::int as n from users where active`,
  );
  assert.equal(b?.n, 2);
});

test('FR-06: every user endpoint × role — 401 without session, 403 for all but bank_admin', async () => {
  const endpoints: Array<['GET' | 'POST' | 'PUT', string, unknown]> = [
    ['GET', URL, undefined],
    ['GET', `${URL}/${ids.trainee}`, undefined],
    ['POST', URL, a.userBody({ branchId: branch })],
    ['PUT', `${URL}/${ids.trainee}`, a.userBody({ branchId: branch })],
    ['POST', `${URL}/${ids.trainee}/disable`, undefined],
    ['POST', `${URL}/${ids.disabled}/enable`, undefined],
  ];
  let cells = 0;
  for (const [method, url, payload] of endpoints) {
    for (const who of ['none', 'trainee', 'manager', 'platform'] as const) {
      const token = who === 'none' ? undefined : await a.seeded(dbs, ids, who);
      const res = await a.call(server, method, url, token, payload);
      assert.equal(res.statusCode, who === 'none' ? 401 : 403, `${who} ${method} ${url}`);
      cells++;
    }
  }
  assert.equal(cells, 24);
  assert.equal(await h.countRows(dbs, 'users'), 8);
});

test('FR-06/FR-02: disabling a user ends their sessions at once; enabling does not revive them', async () => {
  const token = await a.seeded(dbs, ids, 'trainee');
  assert.equal((await a.call(server, 'GET', '/api/v1/me', token)).statusCode, 200);
  await a.call(server, 'POST', `${URL}/${ids.trainee}/disable`, admin);
  assert.equal((await a.call(server, 'GET', '/api/v1/me', token)).statusCode, 401);
  await a.call(server, 'POST', `${URL}/${ids.trainee}/enable`, admin);
  assert.equal((await a.call(server, 'GET', '/api/v1/me', token)).statusCode, 401);
  const again = await a.call(server, 'POST', `${URL}/${ids.trainee}/enable`, admin);
  assert.equal(again.statusCode, 200, 'enabling an active user is a no-op');
  assert.equal((await a.auditRows(dbs, 'user.enable')).length, 1, 'the no-op is not audited');
});
