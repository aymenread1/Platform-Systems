// T-14 / FR-06 (critical): the seat limit and the last-admin rule under concurrency, plus a
// fast-check model. 10 parallel creates (or enables) at n−1 → exactly one success; two last admins
// disabling each other at once → exactly one refused (repeated); random sequences of creates,
// enables, disables and role changes never leave more active trainees than seats, and every
// answer matches a reference model.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { LAST_ADMIN, SEATS_FULL } from '@beh/shared';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';
import * as s from './stress-helpers.ts';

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

const codes = (rs: Array<{ statusCode: number }>) => rs.map((r) => r.statusCode).sort();

test('FR-06: concurrency — 10 parallel trainee creates at n−1 → exactly one 201', async () => {
  const bank = await a.bank(dbs, 5, 4);
  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      a.call(server, 'POST', URL, bank.adminToken, a.userBody({ branchId: bank.branch })),
    ),
  );
  assert.deepEqual(codes(results), [201, ...Array(9).fill(409)]);
  for (const r of results.filter((x) => x.statusCode === 409))
    assert.equal(r.json().type, SEATS_FULL);
  assert.equal(await a.activeTrainees(dbs, bank.id), 5);
});

test('FR-06: concurrency — 10 parallel enables of disabled trainees at n−1 → exactly one 200', async () => {
  const bank = await a.bank(dbs, 3, 2);
  const off = await Promise.all(Array.from({ length: 10 }, () => addUser(bank, 'trainee', false)));
  const results = await Promise.all(
    off.map((id) => a.call(server, 'POST', `${URL}/${id}/enable`, bank.adminToken)),
  );
  assert.deepEqual(codes(results), [200, ...Array(9).fill(409)]);
  assert.equal(await a.activeTrainees(dbs, bank.id), 3);
});

test('FR-06: concurrency — the two last admins disable each other at once → one refused (×5)', async () => {
  for (let round = 0; round < 5; round++) {
    const bank = await a.bank(dbs, 5);
    const second = await addUser(bank, 'bank_admin', true);
    const secondToken = await a.sessionFor(dbs, second, bank.id);
    const results = await Promise.all([
      a.call(server, 'POST', `${URL}/${second}/disable`, bank.adminToken),
      a.call(server, 'POST', `${URL}/${bank.admin}/disable`, secondToken),
    ]);
    const sorted = codes(results);
    // The loser is refused by the rule (409) or, if its session was already ended, at the door
    // (401); either way exactly one admin stays active.
    assert.equal(sorted[0], 200, `round ${round}: ${sorted}`);
    assert.ok([401, 409].includes(sorted[1] as number), `round ${round}: ${sorted}`);
    const refused = results.find((r) => r.statusCode === 409);
    if (refused) assert.equal(refused.json().type, LAST_ADMIN);
    const [n] = await withTenant(
      dbs.owner,
      bank.id,
      (tx) => tx`select count(*)::int as n from users where role = 'bank_admin' and active`,
    );
    assert.equal(n?.n, 1, `round ${round}`);
  }
});

type Op =
  | { kind: 'create'; role: Role }
  | { kind: 'enable' | 'disable'; pick: number }
  | { kind: 'role'; pick: number; role: Role };

const roleArb = fc.constantFrom<Role>('trainee', 'manager', 'bank_admin');
const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant('create' as const), role: roleArb }),
  fc.record({ kind: fc.constantFrom('enable' as const, 'disable' as const), pick: fc.nat(20) }),
  fc.record({ kind: fc.constant('role' as const), pick: fc.nat(20), role: roleArb }),
);

interface ModelUser {
  id: string;
  role: Role;
  active: boolean;
}

/** The FR-06 seat rule as a reference: a change that adds an active trainee needs a free seat. */
function allowed(users: ModelUser[], limit: number, before: ModelUser | null, after: ModelUser) {
  const used = users.filter((u) => u.role === 'trainee' && u.active).length;
  const held = before !== null && before.role === 'trainee' && before.active;
  return !(after.role === 'trainee' && after.active) || held || used < limit;
}

async function apply(bank: a.Bank, users: ModelUser[], op: Op, limit: number) {
  if (op.kind === 'create') {
    const next = { id: '', role: op.role, active: true };
    const res = await a.call(
      server,
      'POST',
      URL,
      bank.adminToken,
      a.userBody({ role: op.role, branchId: bank.branch }),
    );
    assert.equal(res.statusCode, allowed(users, limit, null, next) ? 201 : 409, JSON.stringify(op));
    if (res.statusCode === 201) users.push({ ...next, id: res.json().id });
    return;
  }
  const cur = users[op.pick % Math.max(users.length, 1)];
  if (!cur) return;
  const next =
    op.kind === 'role' ? { ...cur, role: op.role } : { ...cur, active: op.kind === 'enable' };
  const res =
    op.kind === 'role'
      ? await a.call(
          server,
          'PUT',
          `${URL}/${cur.id}`,
          bank.adminToken,
          a.userBody({ role: op.role, branchId: bank.branch }),
        )
      : await a.call(server, 'POST', `${URL}/${cur.id}/${op.kind}`, bank.adminToken);
  const ok = allowed(users, limit, cur, next);
  assert.equal(res.statusCode, ok ? 200 : 409, JSON.stringify(op));
  if (ok) Object.assign(cur, next);
}

test('FR-06: property — random operation sequences never exceed the seat limit and match the model', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 4 }),
      fc.array(opArb, { maxLength: 14 }),
      async (limit, ops) => {
        const bank = await a.bank(dbs, limit);
        const users: ModelUser[] = [];
        for (const op of ops) {
          await apply(bank, users, op, limit);
          const real = await a.activeTrainees(dbs, bank.id);
          assert.ok(real <= limit, `${real} > ${limit}`);
          assert.equal(real, users.filter((u) => u.role === 'trainee' && u.active).length);
        }
      },
    ),
    { numRuns: 30 },
  );
});

// FIX-04 / gate D-21: the seat races at 200 requests at once (stress-helpers.ts rules).
test('FR-06: stress — 200 parallel trainee creates at n−1 → exactly one 201, 199 × 409 SEATS_FULL', async () => {
  const bank = await a.bank(dbs, 50, 49);
  const results = await s.burst(s.STRESS, () =>
    s.served(() =>
      a.call(server, 'POST', URL, bank.adminToken, a.userBody({ branchId: bank.branch })),
    ),
  );
  assert.deepEqual(s.tally(results), { 201: 1, 409: 199 });
  for (const r of results.filter((x) => x.statusCode === 409))
    assert.equal(r.json().type, SEATS_FULL);
  assert.equal(await a.activeTrainees(dbs, bank.id), 50);
  assert.equal((await a.auditRows(dbs, 'user.create')).length, 1);
});

test('FR-06: stress — 200 parallel creates with seats for all → 200 × 201, 200 distinct users', async () => {
  const bank = await a.bank(dbs, 1000, 0);
  const results = await s.burst(s.STRESS, () =>
    s.served(() =>
      a.call(server, 'POST', URL, bank.adminToken, a.userBody({ branchId: bank.branch })),
    ),
  );
  assert.deepEqual(s.tally(results), { 201: 200 });
  assert.equal(new Set(results.map((r) => r.json().id)).size, 200);
  assert.equal(await a.activeTrainees(dbs, bank.id), 200);
});

test('FR-06: stress — 200 parallel enables at n−1 → exactly one 200, 199 × 409', async () => {
  const bank = await a.bank(dbs, 10, 9);
  const off = await s.burst(s.STRESS, () => addUser(bank, 'trainee', false));
  const results = await s.burst(s.STRESS, (i) =>
    s.served(() => a.call(server, 'POST', `${URL}/${off[i]}/enable`, bank.adminToken)),
  );
  assert.deepEqual(s.tally(results), { 200: 1, 409: 199 });
  assert.equal(await a.activeTrainees(dbs, bank.id), 10);
});
