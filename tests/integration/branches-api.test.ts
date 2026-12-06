// T-14 / FR-05 (medium, tested as critical with FR-06): branches of the bank admin's own bank.
// Robust BVA on name (1/2/3/119/120/121) and code (0/1/2/19/20/21 + classes), uniqueness inside
// one bank only (archived names count), archive instead of delete (trainees and history kept,
// hidden from lists and from new assignments), managers (only active managers of this bank),
// every endpoint × role (401/403), another bank's branch → 404 with the unknown-id body, audit.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { BRANCH_NAME_TAKEN } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
const URL = '/api/v1/admin/branches';
let ids: Record<h.UserKey, string>;
let server: FastifyInstance;
let admin: string;

before(async () => {
  await h.prepare(dbs);
  server = await a.buildServer(dbs);
});
beforeEach(async () => {
  await h.reset(dbs);
  ids = await h.seed(dbs);
  admin = await a.seeded(dbs, ids, 'admin');
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const create = (payload: unknown, token = admin) => a.call(server, 'POST', URL, token, payload);
const list = async (token = admin) => (await a.call(server, 'GET', URL, token)).json().items;
const branchOf = async (bank: string) => {
  const [b] = await withTenant(dbs.owner, bank, (tx) => tx`select id from branches limit 1`);
  return String(b?.id);
};

test('FR-05: create, list, rename — 201/200 with trainees and managers; audited', async () => {
  const res = await create({ name: '  فرع العليا  ', code: 'OLY-01' });
  assert.equal(res.statusCode, 201);
  const b = res.json();
  assert.deepEqual(
    { ...b, id: undefined },
    {
      id: undefined,
      name: 'فرع العليا',
      code: 'OLY-01',
      trainees: 0,
      managers: [],
    },
  );
  const items = await list();
  assert.deepEqual(
    items.map((x: { name: string }) => x.name),
    ['الفرع', 'فرع العليا'],
  );
  assert.equal(items[0].trainees, 1, 'the seeded branch has one active trainee');
  const put = await a.call(server, 'PUT', `${URL}/${b.id}`, admin, { name: 'فرع الملز' });
  assert.equal(put.statusCode, 200);
  assert.deepEqual([put.json().name, put.json().code], ['فرع الملز', null]);
  assert.equal((await a.auditRows(dbs, 'branch.create'))[0]?.target, `branch:${b.id}`);
  assert.equal((await a.auditRows(dbs, 'branch.update')).length, 1);
});

test('FR-05: robust BVA — name 1/2/3/119/120/121 and code 0/1/2/19/20/21 + bad characters', async () => {
  let i = 0;
  const uniq = (len: number) => `${i++}`.padEnd(len, 'ف').slice(0, len);
  for (const len of [1, 2, 3, 119, 120, 121]) {
    const res = await create({ name: uniq(len) });
    assert.equal(res.statusCode, len >= 2 && len <= 120 ? 201 : 422, `name ${len}`);
  }
  for (const len of [0, 1, 2, 19, 20, 21]) {
    const res = await create({ name: uniq(10), code: 'C'.repeat(len) });
    assert.equal(res.statusCode, len >= 1 && len <= 20 ? 201 : 422, `code ${len}`);
  }
  for (const code of ['a b', 'فرع', 'x;drop', "1'--", 'a.b', 'a/b']) {
    assert.equal((await create({ name: uniq(10), code })).statusCode, 422, code);
  }
  for (const payload of [{}, { name: 'فرع', tenantId: h.BANK_B }, { name: 7 }, '{']) {
    assert.ok([400, 422].includes((await create(payload)).statusCode), JSON.stringify(payload));
  }
});

test('FR-05: names are unique inside one bank only, archived names included → 409', async () => {
  const dup = await create({ name: 'الفرع' });
  assert.equal(dup.statusCode, 409);
  assert.equal(dup.json().type, BRANCH_NAME_TAKEN);
  const adminB = await a.seeded(dbs, ids, 'adminB');
  assert.equal((await create({ name: 'فرع جديد' }, adminB)).statusCode, 201);
  assert.equal((await create({ name: 'فرع جديد' })).statusCode, 201, 'same name in another bank');
  const id = (await create({ name: 'فرع مؤرشف' })).json().id;
  await a.call(server, 'POST', `${URL}/${id}/archive`, admin);
  assert.equal((await create({ name: 'فرع مؤرشف' })).statusCode, 409);
  const other = (await create({ name: 'فرع آخر' })).json().id;
  assert.equal(
    (await a.call(server, 'PUT', `${URL}/${other}`, admin, { name: 'الفرع' })).statusCode,
    409,
  );
});

test('FR-05: archiving a branch with trainees keeps them and their data, hides the branch', async () => {
  const branch = await branchOf(h.BANK_A);
  const res = await a.call(server, 'POST', `${URL}/${branch}/archive`, admin);
  assert.equal(res.statusCode, 204);
  assert.deepEqual(await list(), []);
  const [kept] = await withTenant(
    dbs.owner,
    h.BANK_A,
    (tx) => tx`select archived_at is not null as archived,
                      (select count(*)::int from users where branch_id = ${branch}) as users
               from branches where id = ${branch}`,
  );
  assert.deepEqual({ ...kept }, { archived: true, users: 4 });
  // Archived: not editable, not archivable twice, no managers, no new users in it.
  assert.equal(
    (await a.call(server, 'PUT', `${URL}/${branch}`, admin, { name: 'جديد' })).statusCode,
    404,
  );
  assert.equal((await a.call(server, 'POST', `${URL}/${branch}/archive`, admin)).statusCode, 404);
  const managers = { userIds: [ids.manager] };
  assert.equal(
    (await a.call(server, 'PUT', `${URL}/${branch}/managers`, admin, managers)).statusCode,
    404,
  );
  const user = await a.call(
    server,
    'POST',
    '/api/v1/admin/users',
    admin,
    a.userBody({ branchId: branch }),
  );
  assert.equal(user.statusCode, 422);
  assert.equal((await a.auditRows(dbs, 'branch.archive')).length, 1);
});

test('FR-05: managers — set, replace, clear; only active managers of this bank (422 otherwise)', async () => {
  const branch = await branchOf(h.BANK_A);
  const put = (userIds: unknown) =>
    a.call(server, 'PUT', `${URL}/${branch}/managers`, admin, { userIds });
  const set = await put([ids.manager]);
  assert.equal(set.statusCode, 200);
  assert.deepEqual(set.json().managers, [{ id: ids.manager, fullName: 'موظف' }]);
  assert.deepEqual(
    (await list())[0].managers.map((m: { id: string }) => m.id),
    [ids.manager],
  );
  for (const bad of [
    [ids.trainee],
    [ids.admin],
    [ids.adminB],
    [randomUUID()],
    [ids.manager, ids.manager],
    ['not-a-uuid'],
    Array.from({ length: 51 }, () => randomUUID()),
  ]) {
    assert.equal((await put(bad)).statusCode, 422, JSON.stringify(bad).slice(0, 60));
  }
  assert.deepEqual((await list())[0].managers.length, 1, 'a refused change kept the old set');
  await h.unrestricted(
    dbs,
    ['users'],
    (tx) => tx`update users set active = false where id = ${ids.manager}`,
  );
  assert.equal((await put([ids.manager])).statusCode, 422, 'a disabled manager');
  assert.deepEqual((await put([])).json().managers, []);
  const audits = await a.auditRows(dbs, 'branch.managers');
  assert.deepEqual(
    audits.map((r) => r.meta),
    [{ managers: 1 }, { managers: 0 }],
  );
});

test('FR-05: another bank’s branch by id → 404 with the body of an unknown id, nothing changed', async () => {
  const foreign = await branchOf(h.BANK_B);
  const unknown = randomUUID();
  const calls: Array<['POST' | 'PUT', (id: string) => string, unknown]> = [
    ['PUT', (id) => `${URL}/${id}`, { name: 'مخترق' }],
    ['POST', (id) => `${URL}/${id}/archive`, undefined],
    ['PUT', (id) => `${URL}/${id}/managers`, { userIds: [] }],
  ];
  for (const [method, url, payload] of calls) {
    const f = await a.call(server, method, url(foreign), admin, payload);
    const u = await a.call(server, method, url(unknown), admin, payload);
    const m = await a.call(server, method, url('%27%20or%201%3D1'), admin, payload);
    for (const r of [f, u, m]) assert.equal(r.statusCode, 404, `${method} ${url('x')}`);
    assert.equal(f.body, u.body);
  }
  const [b] = await withTenant(
    dbs.owner,
    h.BANK_B,
    (tx) => tx`select name, archived_at from branches`,
  );
  assert.deepEqual({ ...b }, { name: 'الفرع', archived_at: null });
});

test('FR-05: every branch endpoint × role — 401 without session, 403 for all but bank_admin', async () => {
  const branch = await branchOf(h.BANK_A);
  const endpoints: Array<['GET' | 'POST' | 'PUT', string, unknown]> = [
    ['GET', URL, undefined],
    ['POST', URL, { name: 'فرع' }],
    ['PUT', `${URL}/${branch}`, { name: 'فرع' }],
    ['POST', `${URL}/${branch}/archive`, undefined],
    ['PUT', `${URL}/${branch}/managers`, { userIds: [] }],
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
  assert.equal(cells, 20);
  assert.equal(await h.countRows(dbs, 'branches'), 3);
});
