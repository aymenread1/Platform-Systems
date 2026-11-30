// T-24 (FR-23, critical): who can be erased and with what confirmation. Decision table (worst
// case): 5 target kinds × 12 confirmation classes (BVA on the length 0/1/254/255, case, spaces,
// someone else's email, the word «حذف», injection, bad shapes) = 60 cells; then the negatives —
// roles 403 (platform_admin too, A-04), another bank / unknown / malformed → one 404 body, no
// session 401, a foreign Origin 403, malformed and oversized bodies 400 — each leaving the user
// untouched and the audit log empty.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { ANONYMIZE_CONFIRM, ANONYMIZE_ROLE } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as a from './admin-helpers.ts';
import * as d from './data-helpers.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
let server: FastifyInstance;
let ids: Record<h.UserKey, string>;
let adminToken: string;

before(async () => {
  await h.prepare(dbs);
  server = await a.buildServer(dbs);
});
beforeEach(async () => {
  await h.reset(dbs);
  ids = await h.seed(dbs);
  adminToken = await a.seeded(dbs, ids, 'admin');
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

type Kind = 'trainee' | 'disabled trainee' | 'manager' | 'other admin' | 'self';

/** A fresh target of `kind` in bank A; returns its id and email. */
async function target(kind: Kind): Promise<{ id: string; email: string }> {
  if (kind === 'self') return { id: ids.admin, email: h.USERS.admin.email };
  const role = kind === 'manager' ? 'manager' : kind === 'other admin' ? 'bank_admin' : 'trainee';
  const email = `x-${randomUUID()}@bank.test`;
  const [u] = await withTenant(
    dbs.owner,
    h.BANK_A,
    (tx) => tx`insert into users (tenant_id, email, full_name, role, branch_id, active, employee_no)
               values (${h.BANK_A}, ${email}, 'هدف', ${role}, (select id from branches limit 1),
                       ${kind !== 'disabled trainee'}, 'E-1') returning id`,
  );
  return { id: String(u?.id), email };
}

type Expect = 'erased' | 'role' | 'mismatch' | 'shape';
const CONFIRMS: Array<[string, (email: string) => unknown, Expect]> = [
  ['exact email', (e) => e, 'erased'],
  ['upper-case email', (e) => e.toUpperCase(), 'erased'],
  ['leading space', (e) => ` ${e}`, 'mismatch'],
  ['one character more', (e) => `${e}x`, 'mismatch'],
  ["someone else's email", () => h.USERS.trainee.email, 'mismatch'],
  ['the word حذف', () => 'حذف', 'mismatch'],
  ['length 1', () => 'a', 'mismatch'],
  ['length 254', () => 'a'.repeat(254), 'mismatch'],
  ['injection', (e) => `${e}' or '1'='1`, 'mismatch'],
  ['length 0', () => '', 'shape'],
  ['length 255', () => 'a'.repeat(255), 'shape'],
  ['not a string', () => 42, 'shape'],
];
const KINDS: Kind[] = ['trainee', 'disabled trainee', 'manager', 'other admin', 'self'];

async function stillThere(id: string): Promise<boolean> {
  const [r] = await h.unrestricted(
    dbs,
    ['users'],
    (tx) => tx`select anonymized_at is null as live from users where id = ${id}`,
  );
  return r?.live === true;
}

test('FR-23: decision table — target kind × confirmation (5 × 12 = 60 cells)', async () => {
  let erased = 0;
  for (const kind of KINDS) {
    for (const [name, confirm, expect] of CONFIRMS) {
      const t = await target(kind);
      const res = await d.erase(server, t.id, adminToken, confirm(t.email));
      const isTrainee = kind.endsWith('trainee');
      const want =
        expect === 'shape'
          ? [422, 'about:blank']
          : !isTrainee
            ? [409, ANONYMIZE_ROLE]
            : expect === 'erased'
              ? [204, undefined]
              : [422, ANONYMIZE_CONFIRM];
      const got = [res.statusCode, res.statusCode === 204 ? undefined : res.json().type];
      assert.deepEqual(got, want, `${kind} / ${name}`);
      assert.equal(await stillThere(t.id), got[0] !== 204, `${kind} / ${name}`);
      if (got[0] === 204) erased++;
    }
  }
  assert.equal(erased, 4);
  assert.equal((await a.auditRows(dbs, 'data.erase')).length, 4);
});

test('FR-23: body shapes — missing, extra or renamed field, array, null → 422; nothing erased', async () => {
  const t = await target('trainee');
  for (const body of [{}, { confirm: t.email, force: true }, { email: t.email }, [t.email], null]) {
    const res = await d.call(server, 'DELETE', d.urlUser(t.id), adminToken, body);
    assert.equal(res.statusCode, 422, JSON.stringify(body));
  }
  for (const raw of ['{"confirm":', 'confirm']) {
    const res = await d.call(server, 'DELETE', d.urlUser(t.id), adminToken, raw);
    assert.equal(res.statusCode, 400, raw);
  }
  const big = await d.erase(server, t.id, adminToken, 'a'.repeat(5000));
  assert.equal(big.statusCode, 400, 'body over the 4 KiB limit');
  const none = await server.inject({
    method: 'DELETE',
    url: d.urlUser(t.id),
    headers: { cookie: `__Host-sid=${adminToken}` },
  });
  assert.equal(none.statusCode, 422, 'no body at all');
  assert.equal(await stillThere(t.id), true);
});

test('FR-23: roles — trainee, manager, platform_admin → 403 (A-04); no session → 401', async () => {
  const t = await target('trainee');
  for (const key of ['trainee', 'manager', 'platform'] as const) {
    const res = await d.erase(server, t.id, await a.seeded(dbs, ids, key), t.email);
    assert.equal(res.statusCode, 403, key);
  }
  assert.equal(
    (await d.call(server, 'DELETE', d.urlUser(t.id), undefined, { confirm: t.email })).statusCode,
    401,
  );
  assert.equal(await stillThere(t.id), true);
  assert.equal((await a.auditRows(dbs, 'data.erase')).length, 0);
});

test('FR-23: another bank, unknown, malformed or injected id → the same 404; nothing erased', async () => {
  const t = await target('trainee');
  const tokenB = await a.seeded(dbs, ids, 'adminB');
  const bodies = new Set<string>();
  for (const [id, token, confirm] of [
    [t.id, tokenB, t.email],
    [ids.traineeB, adminToken, h.USERS.traineeB.email],
    [randomUUID(), adminToken, t.email],
    ['not-a-uuid', adminToken, t.email],
    [encodeURIComponent("' or '1'='1"), adminToken, t.email],
  ] as const) {
    const res = await d.erase(server, id, token, confirm);
    assert.equal(res.statusCode, 404, id);
    bodies.add(res.body);
  }
  assert.equal(bodies.size, 1);
  assert.equal(await stillThere(t.id), true);
  assert.equal(await stillThere(ids.traineeB), true);
  assert.equal((await a.auditRows(dbs, 'data.erase')).length, 0);
});

test('FR-23: CSRF — a DELETE from a foreign Origin is refused before anything runs', async () => {
  const t = await target('trainee');
  const res = await server.inject({
    method: 'DELETE',
    url: d.urlUser(t.id),
    headers: {
      cookie: `__Host-sid=${adminToken}`,
      origin: 'https://evil.example',
      'content-type': 'application/json',
    },
    payload: JSON.stringify({ confirm: t.email }),
  });
  assert.equal(res.statusCode, 403);
  assert.equal(await stillThere(t.id), true);
});

test('FR-23: the database refuses a direct call without a bank-admin session of that bank', async () => {
  const t = await target('trainee');
  const traineeSession = h.sha256(await a.seeded(dbs, ids, 'trainee'));
  const adminB = h.sha256(await a.seeded(dbs, ids, 'adminB'));
  for (const [bank, session] of [
    [h.BANK_A, traineeSession],
    [h.BANK_A, adminB],
    [h.BANK_A, Buffer.alloc(32)],
  ] as const) {
    await assert.rejects(
      withTenant(
        dbs.db,
        bank,
        (tx) =>
          tx`select user_anonymize(${session}, ${new Date(a.CLOCK)}, '1.2.3.4', ${t.id}, ${t.email})`,
      ),
      /bank admin session required/,
    );
    await assert.rejects(
      withTenant(
        dbs.db,
        bank,
        (tx) => tx`select user_export_private(${session}, ${new Date(a.CLOCK)}, ${t.id}, 10)`,
      ),
      /bank admin session required/,
    );
  }
  await assert.rejects(
    withTenant(
      dbs.db,
      h.BANK_A,
      (tx) =>
        tx`select user_export_private(${h.sha256(adminToken)}, ${new Date(a.CLOCK)}, ${t.id}, 0)`,
    ),
    /cap out of range/,
  );
  const outside = await dbs.db`update users set anonymized_at = now() where id = ${t.id}`;
  assert.equal(outside.count, 0, 'no bank set: RLS hides every row');
  assert.equal(await stillThere(t.id), true);
  // once anonymised, no write path can bring the person back (check constraint, 018)
  assert.equal((await d.erase(server, t.id, adminToken, t.email)).statusCode, 204);
  for (const set of ['active = true', "employee_no = 'E-9'", "role = 'manager'"]) {
    await assert.rejects(
      withTenant(dbs.db, h.BANK_A, (tx) =>
        tx.unsafe(`update users set ${set} where id = $1`, [t.id]),
      ),
      /users_anonymized_check/,
      set,
    );
  }
});
