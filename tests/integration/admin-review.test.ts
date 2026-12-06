// T-13 / T-14 review fixes (FR-04, FR-05, FR-06):
// - branch_managers never keeps a user who is no longer an active manager (demotion, disable), and
//   the branch list shows active managers only, even if a stale row exists;
// - assigning managers locks the bank row, so a concurrent demotion cannot leave a stale row;
// - audit: a role change logs {from, to}; an email change logs the changed fields and a sha256 of
//   the new email (never the email) and ends the user's sessions; bank name changes are logged.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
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

const assign = (userIds: string[], token = admin) =>
  a.call(server, 'PUT', `/api/v1/admin/branches/${branch}/managers`, token, { userIds });
const managerRows = async () =>
  (await withTenant(dbs.owner, h.BANK_A, (tx) => tx`select user_id from branch_managers`)).map(
    (r) => String(r.user_id),
  );
const listedManagers = async () =>
  (await a.call(server, 'GET', '/api/v1/admin/branches', admin))
    .json()
    .items[0].managers.map((m: { id: string }) => m.id);
const managerBody = (over: Record<string, unknown> = {}) =>
  a.userBody({
    email: h.USERS.manager.email,
    role: 'manager',
    branchId: branch,
    fullName: 'موظف',
    ...over,
  });

test('FR-05/06: demoting a manager removes their branch assignments; staying a manager keeps them', async () => {
  assert.equal((await assign([ids.manager])).statusCode, 200);
  const kept = await a.call(
    server,
    'PUT',
    `${URL}/${ids.manager}`,
    admin,
    managerBody({ fullName: 'مدير' }),
  );
  assert.equal(kept.statusCode, 200);
  assert.deepEqual(await managerRows(), [ids.manager]);
  for (const role of ['trainee', 'bank_admin'] as const) {
    await assign([]);
    await h.unrestricted(
      dbs,
      ['users'],
      (tx) => tx`update users set role = 'manager', branch_id = null where id = ${ids.manager}`,
    );
    await assign([ids.manager]);
    const res = await a.call(
      server,
      'PUT',
      `${URL}/${ids.manager}`,
      admin,
      managerBody({ role, branchId: branch }),
    );
    assert.equal(res.statusCode, 200, role);
    assert.deepEqual(await managerRows(), [], `demoted to ${role}`);
    assert.deepEqual(await listedManagers(), []);
  }
});

test('FR-05/06: disabling a manager removes their assignments; enabling does not restore them', async () => {
  await assign([ids.manager]);
  assert.equal(
    (await a.call(server, 'POST', `${URL}/${ids.manager}/disable`, admin)).statusCode,
    200,
  );
  assert.deepEqual(await managerRows(), []);
  await a.call(server, 'POST', `${URL}/${ids.manager}/enable`, admin);
  assert.deepEqual(await managerRows(), []);
  assert.deepEqual(await listedManagers(), []);
});

test('FR-05: the branch list shows active managers only, even with a stale row', async () => {
  await assign([ids.manager]);
  // A row left by an older path (before this fix): the user is no longer an active manager.
  await h.unrestricted(
    dbs,
    ['users'],
    (tx) => tx`update users set active = false where id = ${ids.manager}`,
  );
  assert.deepEqual(await managerRows(), [ids.manager]);
  assert.deepEqual(await listedManagers(), []);
});

test('FR-05/06: concurrency — assigning a manager while they are demoted never leaves a stale row (×10)', async () => {
  for (let round = 0; round < 10; round++) {
    await assign([]);
    await h.unrestricted(
      dbs,
      ['users'],
      (tx) => tx`update users set role = 'manager', branch_id = null where id = ${ids.manager}`,
    );
    const [put, demote] = await Promise.all([
      assign([ids.manager]),
      a.call(
        server,
        'PUT',
        `${URL}/${ids.manager}`,
        admin,
        managerBody({ role: 'trainee', branchId: branch }),
      ),
    ]);
    assert.equal(demote.statusCode, 200, `round ${round}`);
    assert.ok([200, 422].includes(put.statusCode), `round ${round}: ${put.statusCode}`);
    assert.deepEqual(await managerRows(), [], `round ${round}: no row for a trainee`);
  }
});

const lastUpdate = async () => (await a.auditRows(dbs, 'user.update')).at(-1)?.meta;

test('FR-06/FR-22: a role change is logged as {from, to}; no change of role logs none', async () => {
  await a.call(
    server,
    'PUT',
    `${URL}/${ids.manager}`,
    admin,
    managerBody({ role: 'trainee', branchId: branch }),
  );
  assert.deepEqual(await lastUpdate(), { from: 'manager', to: 'trainee', fields: 'role' });
  await a.call(
    server,
    'PUT',
    `${URL}/${ids.manager}`,
    admin,
    managerBody({ role: 'trainee', branchId: branch, fullName: 'اسم جديد' }),
  );
  assert.deepEqual(await lastUpdate(), { fields: 'fullName' });
});

test('FR-06/FR-22/FR-23: an email change logs the fields and mailChanged only — no address, no hash', async () => {
  const email = `new-${randomUUID()}@bank-a.sa`;
  const res = await a.call(server, 'PUT', `${URL}/${ids.manager}`, admin, managerBody({ email }));
  assert.equal(res.statusCode, 200);
  const meta = await lastUpdate();
  // A hash of a corporate address could be dictionary-matched after an erasure (FR-23).
  assert.deepEqual(meta, { fields: 'email', mailChanged: true });
  const all0 = JSON.stringify(await a.auditRows(dbs, 'user.update'));
  assert.ok(!all0.includes(createHash('sha256').update(email).digest('hex')), 'no hash of it');
  const all = JSON.stringify(await a.auditRows(dbs, 'user.update'));
  assert.ok(!all.includes(email) && !all.includes('@'), 'the email itself is never logged');
});

test('FR-06/FR-02: an email change ends the user’s sessions; other edits do not', async () => {
  const token = await a.seeded(dbs, ids, 'manager');
  const me = () => a.call(server, 'GET', '/api/v1/me', token);
  await a.call(
    server,
    'PUT',
    `${URL}/${ids.manager}`,
    admin,
    managerBody({ fullName: 'مدير الفرع' }),
  );
  assert.equal((await me()).statusCode, 200, 'a name change keeps the session');
  await a.call(
    server,
    'PUT',
    `${URL}/${ids.manager}`,
    admin,
    managerBody({ email: h.USERS.manager.email.toUpperCase() }),
  );
  assert.equal((await me()).statusCode, 200, 'the same address in other case is not a change');
  await a.call(
    server,
    'PUT',
    `${URL}/${ids.manager}`,
    admin,
    managerBody({ email: 'moved@bank-a.sa' }),
  );
  assert.equal((await me()).statusCode, 401);
});

test('FR-06: a bank admin may change their own email (another admin exists); their session ends', async () => {
  await h.unrestricted(
    dbs,
    ['users'],
    (tx) => tx`update users set role = 'bank_admin' where id = ${ids.manager}`,
  );
  const body = a.userBody({
    email: 'admin2@bank-a.sa',
    role: 'bank_admin',
    branchId: branch,
    fullName: 'موظف',
  });
  const res = await a.call(server, 'PUT', `${URL}/${ids.admin}`, admin, body);
  assert.equal(res.statusCode, 200);
  assert.equal((await a.call(server, 'GET', '/api/v1/me', admin)).statusCode, 401);
  assert.equal((await lastUpdate())?.fields, 'email');
});

test('FR-04/FR-22: bank name and seat changes are logged with the changed fields', async () => {
  const root = await a.seeded(dbs, ids, 'platform');
  const put = (body: Record<string, unknown>) =>
    a.call(server, 'PUT', `/api/v1/platform/tenants/${h.BANK_B}`, root, body);
  await put({ nameAr: 'بنك', nameEn: 'Bank', seatLimit: 100 });
  await put({ nameAr: 'بنك ب', nameEn: 'Bank', seatLimit: 100 });
  await put({ nameAr: 'بنك ب', nameEn: 'Bank B', seatLimit: 50 });
  const metas = (await a.auditRows(dbs, 'tenant.update')).map((r) => r.meta);
  assert.deepEqual(metas, [
    { seatLimit: 100, fields: '' },
    { seatLimit: 100, fields: 'nameAr' },
    { seatLimit: 50, fields: 'nameEn.seatLimit' },
  ]);
});
