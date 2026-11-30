// T-13 / T-14 (FR-04, FR-05, FR-06): the shared input schemas at their boundaries (robust BVA and
// equivalence classes, without a database) and the mapping of database errors to 409 types.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BRANCH_NAME_TAKEN,
  branchInputSchema,
  branchManagersSchema,
  EMAIL_TAKEN,
  SEATS_BELOW_USAGE,
  SEATS_FULL,
  SLUG_TAKEN,
  tenantCreateSchema,
  tenantUpdateSchema,
  userInputSchema,
  userQuerySchema,
} from '@beh/shared';
import fc from 'fast-check';
import { ConflictError, conflictType } from '../../apps/server/src/db/conflict.ts';

const ID = '00000000-0000-4000-8000-000000000001';
const TENANT = {
  nameAr: 'بنك',
  nameEn: 'Bank',
  slug: 'bank-a',
  adminEmail: 'a@b.sa',
  seatLimit: 5,
};
const USER = { fullName: 'سارة', email: 's@x.sa', role: 'trainee', branchId: ID };
const ok = (s: { safeParse(d: unknown): { success: boolean } }, d: unknown) =>
  s.safeParse(d).success;

test('FR-04: tenant schema — robust BVA on names, slug and seat limit', () => {
  for (const len of [1, 2, 3, 119, 120, 121]) {
    assert.equal(
      ok(tenantCreateSchema, { ...TENANT, nameAr: 'ب'.repeat(len) }),
      len >= 2 && len <= 120,
    );
    assert.equal(
      ok(tenantUpdateSchema, { nameAr: 'بب', nameEn: 'b'.repeat(len), seatLimit: 1 }),
      len >= 2 && len <= 120,
    );
  }
  for (const len of [2, 3, 4, 39, 40, 41]) {
    assert.equal(
      ok(tenantCreateSchema, { ...TENANT, slug: 'a'.repeat(len) }),
      len >= 3 && len <= 40,
    );
  }
  for (const seats of [0, 1, 2, 99_999, 100_000, 100_001]) {
    assert.equal(
      ok(tenantCreateSchema, { ...TENANT, seatLimit: seats }),
      seats >= 1 && seats <= 100_000,
    );
  }
  assert.equal(ok(tenantCreateSchema, { ...TENANT, role: 'platform_admin' }), false);
});

test('FR-05: branch schema — name 1…121, code 0…21 and classes; managers 0…51, no duplicates', () => {
  for (const len of [1, 2, 3, 119, 120, 121]) {
    assert.equal(ok(branchInputSchema, { name: 'ف'.repeat(len) }), len >= 2 && len <= 120);
  }
  for (const len of [0, 1, 2, 19, 20, 21]) {
    assert.equal(
      ok(branchInputSchema, { name: 'فرع', code: 'C'.repeat(len) }),
      len >= 1 && len <= 20,
    );
  }
  assert.deepEqual(branchInputSchema.parse({ name: ' فرع ' }), { name: 'فرع', code: null });
  for (const n of [0, 1, 50, 51]) {
    const userIds = Array.from(
      { length: n },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    assert.equal(ok(branchManagersSchema, { userIds }), n <= 50);
  }
  assert.equal(ok(branchManagersSchema, { userIds: [ID, ID] }), false);
});

test('FR-06: user schema — lengths, roles, trainee branch rule, no tenant field', () => {
  for (const len of [1, 2, 3, 99, 100, 101]) {
    assert.equal(
      ok(userInputSchema, { ...USER, fullName: 'س'.repeat(len) }),
      len >= 2 && len <= 100,
    );
  }
  for (const len of [0, 1, 2, 29, 30, 31]) {
    assert.equal(
      ok(userInputSchema, { ...USER, employeeNo: 'E'.repeat(len) }),
      len >= 1 && len <= 30,
    );
  }
  const roles: Array<[string, string | null, boolean]> = [
    ['trainee', ID, true],
    ['trainee', null, false],
    ['manager', null, true],
    ['bank_admin', null, true],
    ['platform_admin', null, false],
    ['TRAINEE', ID, false],
  ];
  for (const [role, branchId, expected] of roles) {
    assert.equal(ok(userInputSchema, { ...USER, role, branchId }), expected, `${role} ${branchId}`);
  }
  assert.equal(ok(userInputSchema, { ...USER, tenantId: ID }), false);
});

test('FR-06: user list query — limit 0/1/100/101, offset −1/0/100000/100001, filters', () => {
  const q = (s: Record<string, string>) => userQuerySchema.safeParse(s).success;
  assert.deepEqual(userQuerySchema.parse({}), { offset: 0, limit: 25 });
  for (const [limit, expected] of [
    ['0', false],
    ['1', true],
    ['100', true],
    ['101', false],
    ['01', false],
  ] as const) {
    assert.equal(q({ limit }), expected, limit);
  }
  for (const [offset, expected] of [
    ['-1', false],
    ['0', true],
    ['100000', true],
    ['100001', false],
  ] as const) {
    assert.equal(q({ offset }), expected, offset);
  }
  assert.equal(q({ role: 'platform_admin' }), false);
  assert.equal(q({ active: 'true', branch: ID, q: 'x'.repeat(100) }), true);
  assert.equal(q({ q: 'x'.repeat(101) }), false);
});

test('FR-04/05/06: conflictType — known constraints map to their 409 type, everything else null', () => {
  const cases: Array<[unknown, string | null]> = [
    [{ code: '23505', constraint_name: 'users_email_key' }, EMAIL_TAKEN],
    [{ code: '23505', constraint_name: 'tenants_slug_key' }, SLUG_TAKEN],
    [{ code: '23505', constraint_name: 'branches_tenant_id_name_key' }, BRANCH_NAME_TAKEN],
    [{ code: '23514', constraint_name: 'users_seat_limit' }, SEATS_FULL],
    [{ code: '23514', constraint_name: 'tenants_seat_usage' }, SEATS_BELOW_USAGE],
    [{ code: '23514', constraint_name: 'tenants_seat_limit_check' }, null],
    [{ code: '23503', constraint_name: 'users_email_key' }, null],
    [{ code: '42501' }, null],
    [{ code: '23505', constraint_name: 'constructor' }, null],
    [{ code: '23514', constraint_name: '__proto__' }, null],
    [null, null],
    [undefined, null],
    [new Error('x'), null],
    [new ConflictError('urn:x'), 'urn:x'],
  ];
  for (const [err, expected] of cases)
    assert.equal(conflictType(err), expected, JSON.stringify(err));
  fc.assert(
    fc.property(fc.constantFrom('23505', '23514', '23503', ''), fc.string(), (code, name) => {
      const t = conflictType({ code, constraint_name: name });
      return (
        t === null || ((code === '23505' || code === '23514') && t.startsWith('urn:beh:problem:'))
      );
    }),
  );
});
