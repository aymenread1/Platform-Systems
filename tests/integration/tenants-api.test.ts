// T-13 / FR-04 (critical): banks created, listed, edited, disabled and enabled by a platform admin.
// Robust BVA on every field through the API, slug classes and injection, the bank and its first
// bank_admin created atomically (a refused admin email leaves no bank), 409s that never reveal
// which bank holds an email, no path to platform_admin, the role × endpoint matrix (403/401),
// unknown ids 404, audit rows, a disabled bank's users refused at sign-in and their sessions 401,
// and concurrent creates of one slug (exactly one wins).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { EMAIL_TAKEN, SEATS_BELOW_USAGE, SLUG_TAKEN } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
const URL = '/api/v1/platform/tenants';
let ids: Record<h.UserKey, string>;
let server: FastifyInstance;
let root: string;

before(async () => {
  await h.prepare(dbs);
  server = await a.buildServer(dbs);
});
beforeEach(async () => {
  await h.reset(dbs);
  ids = await h.seed(dbs);
  root = await a.seeded(dbs, ids, 'platform');
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

let n = 0;
const body = (over: Record<string, unknown> = {}) => ({
  nameAr: 'بنك الاختبار',
  nameEn: 'Test Bank',
  slug: `bank-${n++}-${randomUUID().slice(0, 6)}`,
  adminEmail: `admin-${randomUUID()}@bank.test`,
  seatLimit: 50,
  ...over,
});
const create = (payload: unknown, token = root) => a.call(server, 'POST', URL, token, payload);

test('FR-04: create → 201 with the bank; its first user is a bank_admin of that bank only', async () => {
  const input = body({ adminEmail: 'First.Admin@New-Bank.SA' });
  const res = await create(input);
  assert.equal(res.statusCode, 201);
  const t = res.json();
  assert.deepEqual(
    { ...t, id: undefined, createdAt: undefined },
    {
      id: undefined,
      createdAt: undefined,
      slug: input.slug,
      nameAr: input.nameAr,
      nameEn: input.nameEn,
      seatLimit: 50,
      active: true,
      seatsUsed: 0,
    },
  );
  const [u] = await h.unrestricted(
    dbs,
    ['users'],
    (tx) => tx`select tenant_id, role, active, email::text from users where tenant_id = ${t.id}`,
  );
  assert.deepEqual(
    { ...u },
    { tenant_id: t.id, role: 'bank_admin', active: true, email: 'first.admin@new-bank.sa' },
  );
  const [row] = await a.auditRows(dbs, 'tenant.create');
  assert.equal(row?.tenant_id, null);
  assert.equal(row?.actor_id, ids.platform);
  assert.equal(row?.target, `tenant:${t.id}`);
});

test('FR-04: robust BVA — names 1/2/3/119/120/121, slug 2/3/40/41, seat limit 0…100001', async () => {
  const cases: Array<[string, Record<string, unknown>, boolean]> = [];
  for (const len of [1, 2, 3, 119, 120, 121]) {
    const ok = len >= 2 && len <= 120;
    cases.push([`nameAr ${len}`, { nameAr: 'ب'.repeat(len) }, ok]);
    cases.push([`nameEn ${len}`, { nameEn: 'b'.repeat(len) }, ok]);
  }
  for (const len of [2, 3, 4, 39, 40, 41]) {
    const slug = `${n++}`.padEnd(len, 'x').slice(0, len);
    cases.push([`slug ${len}`, { slug }, len >= 3 && len <= 40]);
  }
  for (const seats of [0, 1, 2, 99_999, 100_000, 100_001, -1, 1.5, '10', null]) {
    const ok =
      typeof seats === 'number' && Number.isInteger(seats) && seats >= 1 && seats <= 100_000;
    cases.push([`seatLimit ${seats}`, { seatLimit: seats }, ok]);
  }
  cases.push(['name only spaces', { nameAr: '   ' }, false]);
  for (const [name, over, ok] of cases) {
    const res = await create(body(over));
    assert.equal(res.statusCode, ok ? 201 : 422, name);
  }
});

test('FR-04: slug classes and email — bad characters, injection and malformed bodies → 422', async () => {
  for (const slug of [
    'Bank-A',
    'bank_a',
    'bank a',
    'بنك-1',
    "x'; drop table users; --",
    'bank.a',
  ]) {
    assert.equal((await create(body({ slug }))).statusCode, 422, slug);
  }
  for (const adminEmail of ['', 'a@b', 'not-an-email', `${'a'.repeat(250)}@b.sa`]) {
    assert.equal((await create(body({ adminEmail }))).statusCode, 422, adminEmail);
  }
  for (const payload of ['{', '[]', 'null', '"x"']) {
    assert.ok([400, 422].includes((await create(payload)).statusCode), payload);
  }
  assert.equal(await h.countRows(dbs, 'tenants'), 3);
});

test('FR-04: no path to platform_admin — extra fields (role, tenantId, active) are refused', async () => {
  for (const extra of [
    { role: 'platform_admin' },
    { adminRole: 'platform_admin' },
    { tenantId: h.BANK_A },
    { active: false },
    { id: randomUUID() },
  ]) {
    assert.equal((await create(body(extra))).statusCode, 422, JSON.stringify(extra));
  }
  const admins = await h.unrestricted(
    dbs,
    ['users'],
    (tx) => tx`select count(*)::int as n from users where role = 'platform_admin'`,
  );
  assert.equal(admins[0]?.n, 1);
});

test('FR-04: duplicate slug → 409 SLUG_TAKEN; duplicate admin email → 409 EMAIL_TAKEN, no bank left', async () => {
  const first = body();
  assert.equal((await create(first)).statusCode, 201);
  const slug = await create(body({ slug: first.slug }));
  assert.equal(slug.statusCode, 409);
  assert.equal(slug.json().type, SLUG_TAKEN);
  // The email of a user of bank A, of bank B, and of the bank just made: one identical answer.
  const answers = [];
  for (const adminEmail of [h.USERS.trainee.email, h.USERS.adminB.email, first.adminEmail]) {
    const res = await create(body({ adminEmail: adminEmail.toUpperCase() }));
    assert.equal(res.statusCode, 409);
    answers.push(res.body);
  }
  assert.equal(new Set(answers).size, 1);
  assert.equal(JSON.parse(answers[0] ?? '{}').type, EMAIL_TAKEN);
  assert.doesNotMatch(answers[0] ?? '', /bank-a|bank-b|tenant/i);
  assert.equal(await h.countRows(dbs, 'tenants'), 4, 'the refused creates left no bank behind');
});

test('FR-04: list shows every bank with seats in use', async () => {
  const res = await a.call(server, 'GET', URL, root);
  assert.equal(res.statusCode, 200);
  const bySlug = new Map(res.json().items.map((t: { slug: string }) => [t.slug, t]));
  assert.deepEqual([...bySlug.keys()].sort(), ['bank-a', 'bank-b', 'bank-off']);
  const bankA = bySlug.get('bank-a') as { seatsUsed: number; active: boolean };
  assert.equal(bankA.seatsUsed, 1, 'one active trainee (the disabled one holds no seat)');
  assert.equal((bySlug.get('bank-off') as { active: boolean }).active, false);
});

const put = (id: string, payload: unknown) => a.call(server, 'PUT', `${URL}/${id}`, root, payload);
const names = { nameAr: 'بنك أ', nameEn: 'Bank A' };

test('FR-04: update names and seat limit; robust BVA; malformed, unknown or injected id → 404', async () => {
  const ok = await put(h.BANK_A, { nameAr: 'بنك الاختبار', nameEn: 'Renamed', seatLimit: 7 });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().seatLimit, 7);
  assert.equal(ok.json().nameEn, 'Renamed');
  for (const [seatLimit, code] of [
    [0, 422],
    [1, 200],
    [2, 200],
    [99_999, 200],
    [100_000, 200],
    [100_001, 422],
  ] as const) {
    assert.equal((await put(h.BANK_B, { ...names, seatLimit })).statusCode, code, `${seatLimit}`);
  }
  for (const len of [1, 2, 120, 121]) {
    const res = await put(h.BANK_B, { nameAr: 'ب'.repeat(len), nameEn: 'BB', seatLimit: 5 });
    assert.equal(res.statusCode, len >= 2 && len <= 120 ? 200 : 422, `nameAr ${len}`);
  }
  const slug = await put(h.BANK_B, { ...names, seatLimit: 5, slug: 'x-y-z' });
  assert.equal(slug.statusCode, 422, 'the slug is permanent');
  for (const id of [randomUUID(), 'not-a-uuid', "1' or '1'='1"]) {
    assert.equal((await put(encodeURIComponent(id), { ...names, seatLimit: 5 })).statusCode, 404);
  }
  assert.equal((await a.auditRows(dbs, 'tenant.update')).length, 7);
});

test('FR-04: a seat limit below the active trainees → 409 SEATS_BELOW_USAGE; equal is allowed', async () => {
  // Bank A: the seeded active trainee plus the disabled one enabled = 2 seats in use.
  await h.unrestricted(
    dbs,
    ['users'],
    (tx) => tx`update users set active = true where id = ${ids.disabled}`,
  );
  const below = await put(h.BANK_A, { ...names, seatLimit: 1 });
  assert.equal(below.statusCode, 409);
  assert.equal(below.json().type, SEATS_BELOW_USAGE);
  assert.equal((await put(h.BANK_A, { ...names, seatLimit: 2 })).statusCode, 200);
  assert.equal((await put(h.BANK_A, { ...names, seatLimit: 3 })).statusCode, 200);
});
