// T-13 / FR-04 (critical): disabling and enabling a bank, and who may manage banks.
// A disabled bank's users are refused at sign-in and their sessions answer 401 at once; enabling
// does not revive old sessions; data is kept. Every platform endpoint × every role (401/403), the
// database refusing a non-platform session even if the route guard were bypassed, and ten
// concurrent creates of one slug (exactly one 201, nine 409).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { SLUG_TAKEN } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';
import * as s from './stress-helpers.ts';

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

const me = (token: string) => a.call(server, 'GET', '/api/v1/me', token);

async function signIn(email: string) {
  await a.call(server, 'POST', '/api/v1/auth/otp/request', undefined, { email });
  const code = a.mailbox.get(email) ?? '000000';
  return a.call(server, 'POST', '/api/v1/auth/otp/verify', undefined, { email, code });
}

test('FR-04: disabled bank → its users cannot sign in and live sessions answer 401; data kept', async () => {
  const admin = await a.seeded(dbs, ids, 'admin');
  const trainee = await a.seeded(dbs, ids, 'trainee');
  const other = await a.seeded(dbs, ids, 'adminB');
  assert.equal((await me(admin)).statusCode, 200);
  a.mailbox.clear();
  const off = await a.call(server, 'POST', `${URL}/${h.BANK_A}/disable`, root);
  assert.equal(off.statusCode, 200);
  assert.equal(off.json().active, false);
  for (const t of [admin, trainee]) assert.equal((await me(t)).statusCode, 401);
  assert.equal((await me(other)).statusCode, 200, 'another bank is untouched');
  const refused = await signIn(h.USERS.admin.email);
  assert.equal(refused.statusCode, 401);
  assert.equal(a.mailbox.has(h.USERS.admin.email), false, 'no code is even mailed');
  assert.equal(await h.countRows(dbs, 'users'), 8, 'users of the disabled bank are kept');

  const on = await a.call(server, 'POST', `${URL}/${h.BANK_A}/enable`, root);
  assert.equal(on.json().active, true);
  assert.equal((await me(admin)).statusCode, 401, 'old sessions are not revived');
  assert.equal((await signIn(h.USERS.admin.email)).statusCode, 200);
  const rows = await a.auditRows(dbs, 'tenant.disable');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.target, `tenant:${h.BANK_A}`);
  assert.equal((await a.auditRows(dbs, 'tenant.enable')).length, 1);
});

test('FR-04: disable/enable twice is idempotent; unknown, malformed and injected ids → 404', async () => {
  for (let i = 0; i < 2; i++) {
    assert.equal(
      (await a.call(server, 'POST', `${URL}/${h.BANK_B}/disable`, root)).statusCode,
      200,
    );
  }
  for (const id of [randomUUID(), 'x', encodeURIComponent("' or 1=1 --")]) {
    for (const action of ['disable', 'enable']) {
      const res = await a.call(server, 'POST', `${URL}/${id}/${action}`, root);
      assert.equal(res.statusCode, 404, `${action} ${id}`);
    }
  }
});

type Who = 'none' | 'trainee' | 'manager' | 'admin' | 'adminB' | 'platform';
const WHO: Who[] = ['none', 'trainee', 'manager', 'admin', 'adminB', 'platform'];

test('FR-04: every platform endpoint × every role — 401 without session, 403 for bank roles', async () => {
  const valid = {
    nameAr: 'بنك',
    nameEn: 'Bank',
    slug: 'matrix-bank',
    adminEmail: 'm@x.sa',
    seatLimit: 5,
  };
  const endpoints: Array<['GET' | 'POST' | 'PUT', string, unknown]> = [
    ['GET', URL, undefined],
    ['POST', URL, valid],
    ['PUT', `${URL}/${h.BANK_A}`, { nameAr: 'بنك', nameEn: 'Bank', seatLimit: 5 }],
    ['POST', `${URL}/${h.BANK_B}/disable`, undefined],
    ['POST', `${URL}/${h.BANK_B}/enable`, undefined],
  ];
  let cells = 0;
  for (const [method, url, payload] of endpoints) {
    for (const who of WHO) {
      if (who === 'platform') continue;
      const token = who === 'none' ? undefined : await a.seeded(dbs, ids, who);
      const res = await a.call(server, method, url, token, payload);
      assert.equal(res.statusCode, who === 'none' ? 401 : 403, `${who} ${method} ${url}`);
      cells++;
    }
  }
  assert.equal(cells, 25);
  assert.equal(await h.countRows(dbs, 'tenants'), 3, 'nothing was created');
  const [bankB] = await h.unrestricted(
    dbs,
    ['tenants'],
    (tx) => tx`select active from tenants where id = ${h.BANK_B}`,
  );
  assert.equal(bankB?.active, true, 'nothing was disabled');
});

test('FR-04: the database refuses a non-platform session even when called directly', async () => {
  for (const who of ['admin', 'trainee'] as const) {
    const token = await a.seeded(dbs, ids, who);
    const sid = h.sha256(token);
    await assert.rejects(
      dbs.db`select platform_tenant_list(${sid}, ${new Date(a.CLOCK)})`,
      /platform admin session required/,
    );
    await assert.rejects(
      dbs.db`select platform_tenant_set_active(${sid}, ${new Date(a.CLOCK)}, '1.2.3.4', ${h.BANK_B}, false)`,
      /platform admin session required/,
    );
  }
  await assert.rejects(
    dbs.db`select platform_tenant_create(${Buffer.alloc(32)}, ${new Date(a.CLOCK)}, '1.2.3.4',
           'forged', 'بنك', 'Bank', 5, 'f@x.sa')`,
    /platform admin session required/,
  );
  // And the app role still cannot write banks itself (001 grants are unchanged).
  await assert.rejects(
    withTenant(dbs.db, h.BANK_A, (tx) => tx`update tenants set seat_limit = 100000`),
    /permission denied/,
  );
});

test('FR-04: concurrency — 10 parallel creates of one slug → exactly one 201, nine 409', async () => {
  const slug = 'race-bank';
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      a.call(server, 'POST', URL, root, {
        nameAr: 'بنك السباق',
        nameEn: 'Race Bank',
        slug,
        adminEmail: `race-${i}@bank.test`,
        seatLimit: 10,
      }),
    ),
  );
  const codes = results.map((r) => r.statusCode).sort();
  assert.deepEqual(codes, [201, ...Array(9).fill(409)]);
  for (const r of results.filter((x) => x.statusCode === 409)) {
    assert.equal(r.json().type, SLUG_TAKEN);
  }
  const admins = await h.unrestricted(
    dbs,
    ['users', 'tenants'],
    (tx) => tx`select count(*)::int as n from users u join tenants t on t.id = u.tenant_id
               where t.slug = ${slug}`,
  );
  assert.equal(admins[0]?.n, 1, 'one bank, one first admin; the losers left nothing');
});

// FIX-04 / gate D-21: the same races at 200 requests at once (stress-helpers.ts rules).
test('FR-04: stress — 200 parallel creates of one slug → exactly one 201, 199 × 409, one first admin', async () => {
  const slug = 'stress-bank';
  const results = await s.burst(s.STRESS, (i) =>
    s.served(() =>
      a.call(server, 'POST', URL, root, {
        nameAr: 'بنك الضغط',
        nameEn: 'Stress Bank',
        slug,
        adminEmail: `stress-${i}@bank.test`,
        seatLimit: 10,
      }),
    ),
  );
  assert.deepEqual(s.tally(results), { 201: 1, 409: 199 });
  for (const r of results.filter((x) => x.statusCode === 409)) {
    assert.equal(r.json().type, SLUG_TAKEN);
  }
  const [n] = await h.unrestricted(
    dbs,
    ['users', 'tenants'],
    (tx) => tx`select count(distinct t.id)::int as banks, count(u.id)::int as admins
               from tenants t left join users u on u.tenant_id = t.id where t.slug = ${slug}`,
  );
  assert.deepEqual({ ...n }, { banks: 1, admins: 1 });
});

test('FR-04: stress — 200 parallel creates of different banks → 200 × 201, 200 banks and admins, ids unique', async () => {
  const results = await s.burst(s.STRESS, (i) =>
    s.served(() =>
      a.call(server, 'POST', URL, root, {
        nameAr: `بنك ${i}`,
        nameEn: `Bank ${i}`,
        slug: `stress-${i}`,
        adminEmail: `first-${i}@stress.test`,
        seatLimit: 5,
      }),
    ),
  );
  assert.deepEqual(s.tally(results), { 201: 200 });
  assert.equal(new Set(results.map((r) => r.json().id)).size, 200);
  const [n] = await h.unrestricted(
    dbs,
    ['users', 'tenants'],
    (tx) => tx`select (select count(*)::int from tenants where slug like 'stress-%') as banks,
                      (select count(*)::int from users where email like 'first-%@stress.test'
                                                     and role = 'bank_admin') as admins`,
  );
  assert.deepEqual({ ...n }, { banks: 200, admins: 200 });
  assert.equal((await a.auditRows(dbs, 'tenant.create')).length, 200);
});
