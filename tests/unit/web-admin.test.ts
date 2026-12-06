// T-13 / T-14 (FR-04, FR-05, FR-06 UI): the admin clients against a fake fetch (URL, method, body,
// a malformed answer → server, a 409 problem type passed on), the list query string, paging and
// seat texts at their boundaries, form checks with the shared schemas (one message per failing
// field) and the Arabic text of every 409 type.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BRANCH_NAME_TAKEN,
  EMAIL_TAKEN,
  LAST_ADMIN,
  SEATS_BELOW_USAGE,
  SEATS_FULL,
  SLUG_TAKEN,
  tenantCreateSchema,
  userInputSchema,
} from '@beh/shared';
import * as admin from '../../apps/web/src/lib/admin.ts';
import type { FetchLike } from '../../apps/web/src/lib/api.ts';
import {
  adminErrorText,
  CONFLICT_TEXT,
  checkForm,
  FIELD_TEXT,
  orNull,
  toInt,
} from '../../apps/web/src/lib/form.ts';

const ID = '00000000-0000-4000-8000-000000000001';
const TENANT = {
  id: ID,
  slug: 'bank-a',
  nameAr: 'بنك',
  nameEn: 'Bank',
  seatLimit: 5,
  active: true,
  createdAt: '2026-12-01T08:00:00.000Z',
  seatsUsed: 2,
};
const BRANCH = { id: ID, name: 'الفرع', code: null, trainees: 1, managers: [] };
const USER = {
  id: ID,
  fullName: 'سارة',
  email: 's@x.sa',
  role: 'trainee',
  branchId: ID,
  branchName: 'الفرع',
  employeeNo: null,
  active: true,
};

function fake(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const type = status >= 400 ? 'application/problem+json' : 'application/json';
    const payload = status === 204 ? null : JSON.stringify(body);
    return new Response(payload, { status, headers: { 'content-type': type } });
  };
  return { calls, fetchImpl };
}

const call = (f: ReturnType<typeof fake>) => [f.calls[0]?.init.method, f.calls[0]?.url];

test('FR-04: tenant clients — URL, method and body; malformed → server; 409 type passed on', async () => {
  const list = fake(200, { items: [TENANT] });
  assert.ok((await admin.loadTenants(list.fetchImpl)).ok);
  assert.deepEqual(call(list), ['GET', '/api/v1/platform/tenants']);
  const body = {
    nameAr: 'بنك',
    nameEn: 'Bank',
    slug: 'bank-a',
    adminEmail: 'a@b.sa',
    seatLimit: 5,
  };
  const create = fake(201, TENANT);
  assert.ok((await admin.createTenant(body, create.fetchImpl)).ok);
  assert.deepEqual(JSON.parse(String(create.calls[0]?.init.body)), body);
  const put = fake(200, TENANT);
  await admin.updateTenant(ID, { nameAr: 'بنك', nameEn: 'Bank', seatLimit: 9 }, put.fetchImpl);
  assert.deepEqual(call(put), ['PUT', `/api/v1/platform/tenants/${ID}`]);
  for (const [active, path] of [
    [false, 'disable'],
    [true, 'enable'],
  ] as const) {
    const f = fake(200, TENANT);
    await admin.setTenantActive(ID, active, f.fetchImpl);
    assert.deepEqual(call(f), ['POST', `/api/v1/platform/tenants/${ID}/${path}`]);
  }
  const bad = await admin.loadTenants(
    fake(200, { items: [{ ...TENANT, seatLimit: 'x' }] }).fetchImpl,
  );
  assert.deepEqual(bad, { ok: false, error: { kind: 'server' } });
  const taken = await admin.createTenant(body, fake(409, { type: SLUG_TAKEN }).fetchImpl);
  assert.deepEqual(taken, { ok: false, error: { kind: 'conflict', type: SLUG_TAKEN } });
});

test('FR-05: branch clients — list, create, update, managers, archive (204 and errors)', async () => {
  const list = fake(200, { items: [BRANCH] });
  assert.ok((await admin.loadBranches(list.fetchImpl)).ok);
  const c = fake(201, BRANCH);
  await admin.createBranch({ name: 'الفرع', code: null }, c.fetchImpl);
  assert.deepEqual(call(c), ['POST', '/api/v1/admin/branches']);
  const u = fake(200, BRANCH);
  await admin.updateBranch(ID, { name: 'الفرع', code: 'A1' }, u.fetchImpl);
  assert.deepEqual(call(u), ['PUT', `/api/v1/admin/branches/${ID}`]);
  const m = fake(200, BRANCH);
  await admin.setManagers(ID, [ID], m.fetchImpl);
  assert.deepEqual(JSON.parse(String(m.calls[0]?.init.body)), { userIds: [ID] });
  const a = fake(204, null);
  assert.deepEqual(await admin.archiveBranch(ID, a.fetchImpl), { ok: true, value: null });
  assert.deepEqual(call(a), ['POST', `/api/v1/admin/branches/${ID}/archive`]);
  assert.deepEqual(await admin.archiveBranch(ID, fake(404, {}).fetchImpl), {
    ok: false,
    error: { kind: 'notFound' },
  });
});

test('FR-06: user clients and the list query — empty filters dropped, q trimmed and cut at 100', async () => {
  const page = { items: [USER], total: 1, offset: 0, limit: 25, seats: { used: 1, limit: 5 } };
  const l = fake(200, page);
  assert.ok((await admin.loadUsers(admin.NO_FILTER, l.fetchImpl)).ok);
  assert.equal(l.calls[0]?.url, '/api/v1/admin/users?limit=25');
  const f = {
    q: `  ${'a'.repeat(120)} `,
    branch: ID,
    role: 'manager',
    active: 'false',
    offset: 50,
  } as const;
  assert.equal(
    admin.userQuery(f, 100),
    `q=${'a'.repeat(100)}&branch=${ID}&role=manager&active=false&offset=50&limit=100`,
  );
  assert.equal(admin.userQuery({ ...admin.NO_FILTER, q: '   ' }), 'limit=25');
  const body = {
    fullName: 'سارة',
    email: 's@x.sa',
    role: 'trainee',
    branchId: ID,
    employeeNo: null,
  } as const;
  const c = fake(201, USER);
  await admin.createUser(body, c.fetchImpl);
  assert.deepEqual(call(c), ['POST', '/api/v1/admin/users']);
  const u = fake(200, USER);
  await admin.updateUser(ID, body, u.fetchImpl);
  assert.deepEqual(call(u), ['PUT', `/api/v1/admin/users/${ID}`]);
  for (const [active, path] of [
    [false, 'disable'],
    [true, 'enable'],
  ] as const) {
    const s = fake(200, USER);
    await admin.setUserActive(ID, active, s.fetchImpl);
    assert.deepEqual(call(s), ['POST', `/api/v1/admin/users/${ID}/${path}`]);
  }
  const full = await admin.createUser(body, fake(409, { type: SEATS_FULL }).fetchImpl);
  assert.deepEqual(full, { ok: false, error: { kind: 'conflict', type: SEATS_FULL } });
});

test('FR-06: page and seat texts at their boundaries', () => {
  const cases: Array<[number, number, number, string, boolean, boolean]> = [
    [0, 0, 0, 'لا نتائج', false, false],
    [0, 1, 1, '1–1 من 1', false, false],
    [0, 25, 26, '1–25 من 26', false, true],
    [25, 1, 26, '26–26 من 26', true, false],
    [25, 25, 75, '26–50 من 75', true, true],
    [100, 0, 75, 'لا نتائج', true, false],
  ];
  for (const [offset, shown, total, text, prev, next] of cases) {
    assert.equal(admin.pageText(offset, shown, total), text);
    assert.deepEqual(admin.pages(offset, shown, total), { prev, next });
  }
  assert.deepEqual(admin.seatText(4, 5), { text: '4 / 5 مقعدًا مستخدمًا', full: false });
  assert.equal(admin.seatText(5, 5).full, true);
  assert.equal(admin.seatText(6, 5).full, true);
  assert.equal(Object.keys(admin.ROLE_TEXT).length, 3);
});

test('FR-04/06: checkForm — valid value, one message per failing field, unknown failure', () => {
  const msgs = { nameAr: 'a', nameEn: 'b', slug: 'c', adminEmail: 'd', seatLimit: 'e' };
  const good = {
    nameAr: 'بنك',
    nameEn: 'Bank',
    slug: 'bank-a',
    adminEmail: 'A@B.sa',
    seatLimit: 5,
  };
  const ok = checkForm(tenantCreateSchema, good, msgs);
  assert.ok(ok.ok && ok.value.adminEmail === 'a@b.sa');
  const bad = checkForm(tenantCreateSchema, { ...good, slug: 'X', seatLimit: toInt('0') }, msgs);
  assert.deepEqual(bad, { ok: false, errors: { slug: 'c', seatLimit: 'e' } });
  const extra = checkForm(tenantCreateSchema, { ...good, role: 'platform_admin' }, msgs);
  assert.deepEqual(extra, { ok: false, errors: { '': 'تحقّق من البيانات المدخلة وحاول مجددًا.' } });
  const trainee = checkForm(
    userInputSchema,
    { fullName: 'سارة', email: 's@x.sa', role: 'trainee', branchId: orNull(''), employeeNo: null },
    { branchId: FIELD_TEXT.branchId },
  );
  assert.deepEqual(trainee, { ok: false, errors: { branchId: FIELD_TEXT.branchId } });
});

test('FR-04/06: toInt / orNull classes and the Arabic text of every 409 type', () => {
  assert.deepEqual(['5', ' 100000 ', '0', '12345678', '1.5', '-1', '', 'x'].map(toInt), [
    5,
    100000,
    0,
    '12345678',
    '1.5',
    '-1',
    '',
    'x',
  ]);
  assert.deepEqual(['', '  ', 'a'].map(orNull), [null, null, 'a']);
  for (const type of [
    SLUG_TAKEN,
    EMAIL_TAKEN,
    SEATS_FULL,
    SEATS_BELOW_USAGE,
    BRANCH_NAME_TAKEN,
    LAST_ADMIN,
  ]) {
    assert.equal(adminErrorText({ kind: 'conflict', type }), CONFLICT_TEXT[type]);
    assert.match(CONFLICT_TEXT[type] ?? '', /[؀-ۿ]/);
  }
  assert.doesNotMatch(CONFLICT_TEXT[EMAIL_TAKEN] ?? '', /بنك آخر|another/);
  assert.equal(
    adminErrorText({ kind: 'conflict', type: 'urn:x' }),
    'تحقّق من البيانات المدخلة وحاول مجددًا.',
  );
  assert.equal(
    adminErrorText({ kind: 'network' }),
    'تعذّر الاتصال بالخادم. تحقّق من اتصالك وحاول مجددًا.',
  );
});
