// T-14 / FR-06 (critical): the seat limit and the last bank admin.
// Seat limit n−1 / n / n+1 by create, by enabling a disabled trainee and by a role change to
// trainee; the last-admin decision table (self/other × disable/demote × active admins 1/2);
// the worst case over the interacting variables (other seats used × target role × target active ×
// action, 4 × 3 × 2 × 5 − 5 infeasible + 4 × 3 creates = 127 cells). The fast-check model and the
// concurrency paths are in users-race.test.ts.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { LAST_ADMIN, SEATS_FULL } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
const URL = '/api/v1/admin/users';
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

type Role = 'trainee' | 'manager' | 'bank_admin';

/** A user inserted as the owner (bypassing the API, never the seat trigger). */
async function addUser(bank: a.Bank, role: Role, active: boolean): Promise<string> {
  const [u] = await withTenant(
    dbs.owner,
    bank.id,
    (tx) => tx`insert into users (tenant_id, email, full_name, role, branch_id, active)
               values (${bank.id}, ${`${randomUUID()}@bank.test`}, 'موظف', ${role},
                       ${role === 'trainee' ? bank.branch : null}, ${active}) returning id`,
  );
  return String(u?.id);
}

const createIn = (bank: a.Bank, role: Role = 'trainee', token = bank.adminToken) =>
  a.call(server, 'POST', URL, token, a.userBody({ role, branchId: bank.branch }));
const action = (bank: a.Bank, id: string, what: 'disable' | 'enable', token = bank.adminToken) =>
  a.call(server, 'POST', `${URL}/${id}/${what}`, token);
const setRole = (bank: a.Bank, id: string, role: Role, token = bank.adminToken) =>
  a.call(server, 'PUT', `${URL}/${id}`, token, a.userBody({ role, branchId: bank.branch }));

function assertSeatsFull(res: { statusCode: number; json: () => { type: string } }, why: string) {
  assert.equal(res.statusCode, 409, why);
  assert.equal(res.json().type, SEATS_FULL, why);
}

test('FR-06: seat limit n−1 → n by create; at n the next is refused; other roles take no seat', async () => {
  const bank = await a.bank(dbs, 3, 2);
  assert.equal((await createIn(bank)).statusCode, 201, 'n−1 → n');
  assertSeatsFull(await createIn(bank), 'n → n+1');
  assert.equal(await a.activeTrainees(dbs, bank.id), 3);
  assert.equal((await createIn(bank, 'manager')).statusCode, 201);
  assert.equal((await createIn(bank, 'bank_admin')).statusCode, 201);
  const list = (await a.call(server, 'GET', URL, bank.adminToken)).json();
  assert.deepEqual(list.seats, { used: 3, limit: 3 });
});

test('FR-06: seat limit by enabling a disabled trainee and by a role change to trainee', async () => {
  const bank = await a.bank(dbs, 2, 1);
  const off1 = await addUser(bank, 'trainee', false);
  const off2 = await addUser(bank, 'trainee', false);
  const mgr = await addUser(bank, 'manager', true);
  assert.equal((await action(bank, off1, 'enable')).statusCode, 200, 'n−1 → n');
  assertSeatsFull(await action(bank, off2, 'enable'), 'enable at n');
  assertSeatsFull(await setRole(bank, mgr, 'trainee'), 'manager → trainee at n');
  assert.equal(await a.activeTrainees(dbs, bank.id), 2);
  // Freeing a seat lets exactly one through again.
  assert.equal((await action(bank, off1, 'disable')).statusCode, 200);
  assert.equal((await setRole(bank, mgr, 'trainee')).statusCode, 200);
  assertSeatsFull(await action(bank, off2, 'enable'), 'full again');
  // A trainee kept a trainee (renamed) at n is not a new seat.
  assert.equal((await setRole(bank, mgr, 'trainee')).statusCode, 200);
});

test('FR-06: last bank admin — decision table self/other × disable/demote × active admins 1/2', async () => {
  // Rows: target, change, active admins (target included), expected. "other × 1" is infeasible:
  // the acting bank admin is itself active, so another target means at least two.
  const table: Array<['self' | 'other', 'disable' | 'manager' | 'trainee', 1 | 2, 200 | 409]> = [
    ['self', 'disable', 1, 409],
    ['self', 'manager', 1, 409],
    ['self', 'trainee', 1, 409],
    ['self', 'disable', 2, 200],
    ['self', 'manager', 2, 200],
    ['self', 'trainee', 2, 200],
    ['other', 'disable', 2, 200],
    ['other', 'manager', 2, 200],
    ['other', 'trainee', 2, 200],
  ];
  for (const [who, change, admins, expected] of table) {
    const bank = await a.bank(dbs, 5);
    const second = admins === 2 ? await addUser(bank, 'bank_admin', true) : null;
    const target = who === 'self' ? bank.admin : (second as string);
    const res =
      change === 'disable'
        ? await action(bank, target, 'disable')
        : await setRole(bank, target, change);
    const label = `${who} ${change} admins=${admins}`;
    assert.equal(res.statusCode, expected, label);
    if (expected === 409) assert.equal(res.json().type, LAST_ADMIN, label);
    const [n] = await withTenant(
      dbs.owner,
      bank.id,
      (tx) => tx`select count(*)::int as n from users where role = 'bank_admin' and active`,
    );
    assert.equal(n?.n, 1, `${label}: exactly one active admin remains`);
  }
});

test('FR-06: worst case — other seats used × target role × target active × action (limit 3)', async () => {
  let cells = 0;
  let refused = 0;
  const actions = ['enable', 'disable', 'toTrainee', 'toManager', 'rename'] as const;
  for (const used of [0, 1, 2, 3]) {
    for (const role of ['trainee', 'manager', 'bank_admin'] as const) {
      for (const active of [true, false]) {
        const holds = role === 'trainee' && active;
        if (used + (holds ? 1 : 0) > 3) continue; // infeasible: the bank would already be over
        for (const act of actions) {
          const bank = await a.bank(dbs, 3, used);
          const id = await addUser(bank, role, active);
          const after = {
            role: act === 'toTrainee' ? 'trainee' : act === 'toManager' ? 'manager' : role,
            active: act === 'enable' ? true : act === 'disable' ? false : active,
          };
          const takes = after.role === 'trainee' && after.active;
          const ok = !takes || holds || used + 1 <= 3;
          const res =
            act === 'enable' || act === 'disable'
              ? await action(bank, id, act)
              : await setRole(bank, id, after.role as Role);
          const label = `used=${used} ${role} active=${active} ${act}`;
          if (ok) assert.equal(res.statusCode, 200, label);
          else assertSeatsFull(res, label);
          assert.ok((await a.activeTrainees(dbs, bank.id)) <= 3, label);
          cells++;
          if (!ok) refused++;
        }
      }
    }
  }
  for (const used of [0, 1, 2, 3]) {
    for (const role of ['trainee', 'manager', 'bank_admin'] as const) {
      const bank = await a.bank(dbs, 3, used);
      const res = await createIn(bank, role);
      assert.equal(
        res.statusCode,
        role === 'trainee' && used === 3 ? 409 : 201,
        `create ${role} ${used}`,
      );
      cells++;
    }
  }
  assert.equal(cells, 127);
  assert.equal(refused, 3);
});
