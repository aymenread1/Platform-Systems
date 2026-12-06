// Gate cycle 2 delta M1 (FR-04 / FR-05 / FR-06, critical): U+0000 in every text field of the bank,
// branch and user create and update bodies. PostgreSQL text cannot hold it, so without the
// `textField` refusal it reaches SQL as a 500. Each case: 422, never 5xx, and the tenants,
// branches and users tables are byte-for-byte unchanged (nothing created, nothing edited).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
let ids: Record<h.UserKey, string>;
let server: FastifyInstance;
let root: string;
let admin: string;
let branch: string;

before(async () => {
  await h.prepare(dbs);
  server = await a.buildServer(dbs);
});
beforeEach(async () => {
  await h.reset(dbs);
  ids = await h.seed(dbs);
  root = await a.seeded(dbs, ids, 'platform');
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

/** A digest of every row of the three admin tables (owner, RLS lifted). */
async function snapshot(): Promise<string> {
  const rows = await h.unrestricted(
    dbs,
    ['tenants', 'branches', 'users'],
    (tx) => tx`select
      (select md5(coalesce(string_agg(t::text, ',' order by t.id), '')) from tenants t) as t,
      (select md5(coalesce(string_agg(b::text, ',' order by b.id), '')) from branches b) as b,
      (select md5(coalesce(string_agg(u::text, ',' order by u.id), '')) from users u) as u`,
  );
  return JSON.stringify(rows[0]);
}

/** The null byte at the start, in the middle and at the end of an otherwise valid value. */
const poison = (valid: string) => [
  `\u0000${valid}`,
  `${valid.slice(0, 1)}\u0000${valid.slice(1)}`,
  `${valid}\u0000`,
];

type Method = 'POST' | 'PUT';
interface Route {
  name: string;
  method: Method;
  url: () => string;
  token: () => string;
  body: () => Record<string, unknown>;
  fields: Record<string, string>;
}

const routes: Route[] = [
  {
    name: 'FR-04 POST /platform/tenants',
    method: 'POST',
    url: () => '/api/v1/platform/tenants',
    token: () => root,
    body: () => ({
      nameAr: 'بنك الاختبار',
      nameEn: 'Test Bank',
      slug: `nb-${randomUUID().slice(0, 8)}`,
      adminEmail: `nb-${randomUUID()}@bank.test`,
      seatLimit: 50,
    }),
    fields: {
      nameAr: 'بنك الاختبار',
      nameEn: 'Test Bank',
      slug: 'nb-bank',
      adminEmail: 'nb@bank.test',
    },
  },
  {
    name: 'FR-04 PUT /platform/tenants/:id',
    method: 'PUT',
    url: () => `/api/v1/platform/tenants/${h.BANK_A}`,
    token: () => root,
    body: () => ({ nameAr: 'بنك معدل', nameEn: 'Edited Bank', seatLimit: 50 }),
    fields: { nameAr: 'بنك معدل', nameEn: 'Edited Bank' },
  },
  {
    name: 'FR-05 POST /admin/branches',
    method: 'POST',
    url: () => '/api/v1/admin/branches',
    token: () => admin,
    body: () => ({ name: `فرع ${randomUUID().slice(0, 6)}`, code: 'NB-1' }),
    fields: { name: 'فرع جديد', code: 'NB-1' },
  },
  {
    name: 'FR-05 PUT /admin/branches/:id',
    method: 'PUT',
    url: () => `/api/v1/admin/branches/${branch}`,
    token: () => admin,
    body: () => ({ name: 'فرع معدل', code: 'NB-2' }),
    fields: { name: 'فرع معدل', code: 'NB-2' },
  },
  {
    name: 'FR-06 POST /admin/users',
    method: 'POST',
    url: () => '/api/v1/admin/users',
    token: () => admin,
    body: () => a.userBody({ branchId: branch, employeeNo: 'E-1' }),
    fields: { fullName: 'سارة أحمد', email: 'sara@bank.test', employeeNo: 'E-1' },
  },
  {
    name: 'FR-06 PUT /admin/users/:id',
    method: 'PUT',
    url: () => `/api/v1/admin/users/${ids.trainee}`,
    token: () => admin,
    body: () => a.userBody({ branchId: branch, email: h.USERS.trainee.email, employeeNo: 'E-2' }),
    fields: { fullName: 'سارة أحمد', email: h.USERS.trainee.email, employeeNo: 'E-2' },
  },
];

for (const r of routes) {
  test(`FR-04/05/06 (gate M1) ${r.name}: U+0000 in every text field → 422, no 5xx, nothing stored or changed`, async () => {
    const before = await snapshot();
    for (const [field, valid] of Object.entries(r.fields)) {
      for (const value of poison(valid)) {
        const res = await a.call(server, r.method, r.url(), r.token(), {
          ...r.body(),
          [field]: value,
        });
        const label = `${field}=${JSON.stringify(value)}`;
        assert.ok(res.statusCode < 500, `${label}: ${res.statusCode}`);
        assert.equal(res.statusCode, 422, label);
      }
    }
    assert.equal(await snapshot(), before, 'no row created or edited');
    const ok = await a.call(server, r.method, r.url(), r.token(), r.body());
    assert.ok([200, 201].includes(ok.statusCode), `control ${ok.statusCode} ${ok.body}`);
  });
}
