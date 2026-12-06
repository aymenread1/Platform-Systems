import {
  type BankRole,
  type Branch,
  type BranchList,
  branchListSchema,
  branchSchema,
  type Tenant,
  type TenantCreate,
  type TenantList,
  type TenantUpdate,
  tenantListSchema,
  tenantSchema,
  type User,
  type UserInput,
  type UserList,
  userListSchema,
  userSchema,
} from '@beh/shared';
import { call, type FetchLike, request } from './api.ts';
import type { Outcome } from './auth.ts';
import { fill, messages } from './i18n.ts';

// FR-04 / FR-05 / FR-06 clients. Every answer is validated with the shared schema; the server
// re-checks role, bank and every rule (the UI only helps).

const enc = encodeURIComponent;

export const loadTenants = (f?: FetchLike): Promise<Outcome<TenantList>> =>
  call('/platform/tenants', tenantListSchema, {}, f);
export const createTenant = (t: TenantCreate, f?: FetchLike): Promise<Outcome<Tenant>> =>
  call('/platform/tenants', tenantSchema, { method: 'POST', body: t }, f);
export const updateTenant = (id: string, t: TenantUpdate, f?: FetchLike) =>
  call(`/platform/tenants/${enc(id)}`, tenantSchema, { method: 'PUT', body: t }, f);
export const setTenantActive = (id: string, active: boolean, f?: FetchLike) =>
  call(
    `/platform/tenants/${enc(id)}/${active ? 'enable' : 'disable'}`,
    tenantSchema,
    { method: 'POST' },
    f,
  );

export const loadBranches = (f?: FetchLike): Promise<Outcome<BranchList>> =>
  call('/admin/branches', branchListSchema, {}, f);
export const createBranch = (b: { name: string; code: string | null }, f?: FetchLike) =>
  call('/admin/branches', branchSchema, { method: 'POST', body: b }, f);
export const updateBranch = (id: string, b: { name: string; code: string | null }, f?: FetchLike) =>
  call(`/admin/branches/${enc(id)}`, branchSchema, { method: 'PUT', body: b }, f);
export const setManagers = (
  id: string,
  userIds: string[],
  f?: FetchLike,
): Promise<Outcome<Branch>> =>
  call(
    `/admin/branches/${enc(id)}/managers`,
    branchSchema,
    { method: 'PUT', body: { userIds } },
    f,
  );

export async function archiveBranch(id: string, f?: FetchLike): Promise<Outcome<null>> {
  const res = await request(`/admin/branches/${enc(id)}/archive`, { method: 'POST' }, f);
  return res.ok ? { ok: true, value: null } : res;
}

export interface UserFilter {
  q: string;
  branch: string;
  role: '' | BankRole;
  active: '' | 'true' | 'false';
  offset: number;
}
export const PAGE_SIZE = 25;
export const NO_FILTER: UserFilter = { q: '', branch: '', role: '', active: '', offset: 0 };

/** The list query string: empty filters are left out. O(fields). */
export function userQuery(f: UserFilter, limit = PAGE_SIZE): string {
  const p = new URLSearchParams();
  if (f.q.trim()) p.set('q', f.q.trim().slice(0, 100));
  if (f.branch) p.set('branch', f.branch);
  if (f.role) p.set('role', f.role);
  if (f.active) p.set('active', f.active);
  if (f.offset > 0) p.set('offset', String(f.offset));
  p.set('limit', String(limit));
  return p.toString();
}

export const loadUsers = (
  filter: UserFilter,
  f?: FetchLike,
  limit?: number,
): Promise<Outcome<UserList>> =>
  call(`/admin/users?${userQuery(filter, limit)}`, userListSchema, {}, f);
export const createUser = (u: UserInput, f?: FetchLike): Promise<Outcome<User>> =>
  call('/admin/users', userSchema, { method: 'POST', body: u }, f);
export const updateUser = (id: string, u: UserInput, f?: FetchLike): Promise<Outcome<User>> =>
  call(`/admin/users/${enc(id)}`, userSchema, { method: 'PUT', body: u }, f);
export const setUserActive = (id: string, active: boolean, f?: FetchLike): Promise<Outcome<User>> =>
  call(
    `/admin/users/${enc(id)}/${active ? 'enable' : 'disable'}`,
    userSchema,
    { method: 'POST' },
    f,
  );

export const ROLE_TEXT = messages(
  { trainee: 'متدرّب', manager: 'مدير فرع', bank_admin: 'مسؤول البنك' },
  { trainee: 'Trainee', manager: 'Branch manager', bank_admin: 'Bank admin' },
) satisfies Readonly<Record<BankRole, string>>;

const TEXT = messages(
  { none: 'لا نتائج', page: '{from}–{to} من {total}', seats: '{used} / {limit} مقعدًا مستخدمًا' },
  { none: 'No results', page: '{from}–{to} of {total}', seats: '{used} / {limit} seats used' },
);

/** «41–60 من 75» for the page at `offset`; «لا نتائج» when empty. O(1). */
export function pageText(offset: number, shown: number, total: number): string {
  if (total === 0 || shown === 0) return TEXT.none;
  return fill(TEXT.page, { from: offset + 1, to: offset + shown, total });
}

/** Whether there is a page before / after the one at `offset`. O(1). */
export const pages = (offset: number, shown: number, total: number) => ({
  prev: offset > 0,
  next: offset + shown < total,
});

/** «3 / 5 مقاعد مستخدمة» and whether the bank is full. O(1). */
export function seatText(used: number, limit: number): { text: string; full: boolean } {
  return { text: fill(TEXT.seats, { used, limit }), full: used >= limit };
}
