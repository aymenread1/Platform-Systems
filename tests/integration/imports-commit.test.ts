// T-16 / FR-07 (critical): the atomic commit — every valid row or nothing. Happy path (branches
// created, rows deleted, audit), idempotency, BVA on free seats (needed = free − 1 / free / free+1),
// re-validation against changes made after the preview (address taken, branch archived), expiry
// BVA, nothing to apply, and the 012 statement-level seat trigger.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { IMPORT_EXPIRED, IMPORT_NOTHING, IMPORT_STALE, SEATS_FULL } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';
import * as m from './import-helpers.ts';

const dbs = h.openDbs();
let server: FastifyInstance;

before(async () => {
  await h.prepare(dbs);
  server = await a.buildServer(dbs);
});
beforeEach(() => h.reset(dbs));
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const BRANCH = 'الرئيسي';

async function preview(bank: a.Bank, rows: m.Row[]) {
  const res = await m.upload(server, bank.adminToken, 'u.csv', m.csv(rows));
  assert.equal(res.statusCode, 201);
  return res.json() as { id: string; valid: number; invalid: number };
}
const commit = (bank: a.Bank, id: string) =>
  a.call(server, 'POST', `${m.URL}/${id}/commit`, bank.adminToken);

test('FR-07: commit — valid rows created with branches (new by name), rows deleted, audited', async () => {
  const bank = await a.bank(dbs, 10);
  const p = await preview(bank, [
    m.row(BRANCH, { email: 'a@imp.test', employee_no: '7' }),
    m.row('فرع جديد', { email: 'b@imp.test' }),
    m.row('فرع جديد', { email: 'c@imp.test', role: 'manager' }),
    m.row('', { email: 'd@imp.test', role: 'bank_admin', employee_no: '' }),
    m.row(BRANCH, { email: 'e@imp.test', role: 'boss' }),
  ]);
  const res = await commit(bank, p.id);
  assert.equal(res.statusCode, 200);
  const out = res.json();
  assert.deepEqual([out.status, out.result], ['committed', { created: 4, branches: 1 }]);
  const users = await m.usersOf(dbs, bank.id);
  assert.deepEqual(
    users.filter((u) => u.email.endsWith('@imp.test')),
    [
      {
        email: 'a@imp.test',
        full_name: 'سارة أحمد',
        role: 'trainee',
        branch: BRANCH,
        employee_no: '7',
      },
      {
        email: 'b@imp.test',
        full_name: 'سارة أحمد',
        role: 'trainee',
        branch: 'فرع جديد',
        employee_no: '10234',
      },
      {
        email: 'c@imp.test',
        full_name: 'سارة أحمد',
        role: 'manager',
        branch: 'فرع جديد',
        employee_no: '10234',
      },
      {
        email: 'd@imp.test',
        full_name: 'سارة أحمد',
        role: 'bank_admin',
        branch: null,
        employee_no: null,
      },
    ],
  );
  assert.equal(await m.countIn(dbs, bank.id, 'import_rows'), 0);
  const audit = await a.auditRows(dbs, 'import.commit');
  assert.deepEqual(
    audit.map((r) => [r.target, r.meta]),
    [[`import:${p.id}`, { created: 4, branches: 1 }]],
  );
});

test('FR-07: idempotent — a second commit returns the first result and creates nothing', async () => {
  const bank = await a.bank(dbs, 10);
  const p = await preview(bank, [m.row(BRANCH), m.row(BRANCH)]);
  const first = await commit(bank, p.id);
  const second = await commit(bank, p.id);
  assert.deepEqual([first.statusCode, second.statusCode], [200, 200]);
  assert.deepEqual(second.json(), first.json());
  assert.equal(await a.activeTrainees(dbs, bank.id), 2);
  assert.equal((await a.auditRows(dbs, 'import.commit')).length, 1);
});

test('FR-07: seats BVA — needed = free − 1, free → applied; free + 1 → 409 and nothing created', async () => {
  for (const [extra, want] of [
    [-1, 200],
    [0, 200],
    [1, 409],
  ] as const) {
    const bank = await a.bank(dbs, 6, 3);
    const rows = Array.from({ length: 3 + extra }, () => m.row('فرع آخر'));
    rows.push(m.row('', { role: 'manager' }));
    const p = await preview(bank, rows);
    const before = await m.countIn(dbs, bank.id, 'users');
    const res = await commit(bank, p.id);
    assert.equal(res.statusCode, want, `extra ${extra}`);
    if (want === 409) {
      assert.equal(res.json().type, SEATS_FULL);
      assert.equal(await m.countIn(dbs, bank.id, 'users'), before);
      assert.equal(await m.countIn(dbs, bank.id, 'branches'), 1);
      // Still pending: freeing a seat lets the same preview apply.
      await withTenant(
        dbs.owner,
        bank.id,
        (tx) => tx`
        update users set active = false where id = (select id from users where role = 'trainee' limit 1)`,
      );
      assert.equal((await commit(bank, p.id)).statusCode, 200);
    } else {
      assert.equal(await a.activeTrainees(dbs, bank.id), 6 + extra);
    }
  }
});

test('FR-07: stale preview — address registered or branch archived since → 409, nothing created', async () => {
  const bank = await a.bank(dbs, 10);
  const p = await preview(bank, [m.row(BRANCH, { email: 'late@imp.test' }), m.row(BRANCH)]);
  const made = await a.call(
    server,
    'POST',
    '/api/v1/admin/users',
    bank.adminToken,
    a.userBody({ email: 'late@imp.test', branchId: bank.branch }),
  );
  assert.equal(made.statusCode, 201);
  const res = await commit(bank, p.id);
  assert.deepEqual([res.statusCode, res.json().type], [409, IMPORT_STALE]);
  assert.equal(await a.activeTrainees(dbs, bank.id), 1);

  const q = await preview(bank, [m.row(BRANCH)]);
  await a.call(server, 'POST', `/api/v1/admin/branches/${bank.branch}/archive`, bank.adminToken);
  assert.equal((await commit(bank, q.id)).json().type, IMPORT_STALE);
  assert.equal(await a.activeTrainees(dbs, bank.id), 1);
});

test('FR-07: expiry BVA — 1 ms before expiry applies; at expiry 409 and the rows are purged later', async () => {
  const bank = await a.bank(dbs, 10);
  const setExpiry = (id: string, at: number) =>
    withTenant(
      dbs.owner,
      bank.id,
      (tx) => tx`
      update imports set created_at = ${new Date(at - h.HOUR)}, expires_at = ${new Date(at)}
      where id = ${id}`,
    );
  const live = await preview(bank, [m.row(BRANCH)]);
  await setExpiry(live.id, a.CLOCK + 1);
  assert.equal((await commit(bank, live.id)).statusCode, 200);
  const old = await preview(bank, [m.row(BRANCH)]);
  await setExpiry(old.id, a.CLOCK);
  const res = await commit(bank, old.id);
  assert.deepEqual([res.statusCode, res.json().type], [409, IMPORT_EXPIRED]);
  const view = await a.call(server, 'GET', `${m.URL}/${old.id}`, bank.adminToken);
  assert.deepEqual([view.json().status, view.json().errors.items], ['expired', []]);
  await preview(bank, [m.row(BRANCH)]);
  const [row] = await withTenant(
    dbs.owner,
    bank.id,
    (tx) => tx`
    select status, (select count(*)::int from import_rows where import_id = ${old.id}) as n
    from imports where id = ${old.id}`,
  );
  assert.deepEqual(row, { status: 'expired', n: 0 });
  assert.equal(await a.activeTrainees(dbs, bank.id), 1);
});

test('FR-07: nothing valid to apply → 409 IMPORT_NOTHING', async () => {
  const bank = await a.bank(dbs, 10);
  const p = await preview(bank, [m.row(BRANCH, { role: 'platform_admin' })]);
  assert.equal(p.valid, 0);
  const res = await commit(bank, p.id);
  assert.deepEqual([res.statusCode, res.json().type], [409, IMPORT_NOTHING]);
});

test('FR-06/FR-07: seat trigger per statement — a multi-row insert over the limit fails whole', async () => {
  const bank = await a.bank(dbs, 3, 1);
  const insert = (n: number) =>
    withTenant(
      dbs.owner,
      bank.id,
      (tx) => tx`
      insert into users (tenant_id, email, full_name, role, branch_id)
      select ${bank.id}::uuid, 'st' || g || '-' || ${bank.id} || '@x.test', 'متدرب', 'trainee', ${bank.branch}::uuid
      from generate_series(1, ${n}) g`,
    );
  await assert.rejects(
    insert(3),
    (e: { code?: string; constraint_name?: string }) =>
      e.code === '23514' && e.constraint_name === 'users_seat_limit',
  );
  assert.equal(await a.activeTrainees(dbs, bank.id), 1);
  await insert(2);
  assert.equal(await a.activeTrainees(dbs, bank.id), 3);
});

test('FR-07: emails_registered — any bank, nothing but the address; bank scope restored; ≤ 5,000', async () => {
  await h.seed(dbs);
  const out = await withTenant(dbs.db, h.BANK_A, async (tx) => {
    const found = await tx`select e::text as e from emails_registered(${[
      h.USERS.traineeB.email.toUpperCase(),
      h.USERS.admin.email,
      h.USERS.platform.email,
      'nobody@x.test',
    ]}::citext[]) as e`;
    const [scope] = await tx`select current_setting('app.tenant_id') as t,
      current_setting('app.login_email', true) as l, count(*)::int as n from users`;
    return { found: found.map((r) => r.e), scope };
  });
  assert.deepEqual(out.found, [
    h.USERS.traineeB.email.toUpperCase(),
    h.USERS.admin.email,
    h.USERS.platform.email,
  ]);
  // Bank A's own four users only: the probe opened nothing for the rest of the transaction.
  assert.deepEqual(out.scope, { t: h.BANK_A, l: '', n: 4 });
  const many = Array.from({ length: 5001 }, (_, i) => `x${i}@x.test`);
  await assert.rejects(
    withTenant(dbs.db, h.BANK_A, (tx) => tx`select emails_registered(${many}::citext[])`),
    (e: { code?: string }) => e.code === '22023',
  );
});
