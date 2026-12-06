// T-19 / T-20 (FR-18, FR-19, FR-03, FR-22) critical, negative: every new endpoint refuses other
// roles (403) and anonymous calls (401), another bank's attempt, user or certificate is 404 (as is
// a malformed id or a non-trainee), and the database itself: RLS pinned and forced, column grants
// only, a submitted attempt and a certificate cannot be rewritten or deleted, the public lookup
// returns public fields only, and the serial is sequential per year.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as f from './final-helpers.ts';
import * as h from './helpers.ts';
import * as p from './placement-helpers.ts';

const dbs = h.openDbs();
const clock: p.Clock = { now: Date.parse('2026-12-01T08:00:00.000Z') };
let server: FastifyInstance;
let api: f.Api;
let key: Map<string, f.KeyRow>;
let ids: Record<h.UserKey, string>;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  key = await f.answerKey(dbs);
  server = await p.buildServer(dbs, clock);
  api = { server, dbs, clock };
});
beforeEach(async () => {
  clock.now = Date.parse('2026-12-01T08:00:00.000Z');
  await h.reset(dbs);
  ids = await h.seed(dbs);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const as = (k: h.UserKey) => ({ id: ids[k], bank: h.USERS[k].bank });
const ZERO = '00000000-0000-4000-8000-000000000000';

test('FR-03: roles — trainee endpoints refuse manager, bank_admin, platform (403); admin ones refuse trainee and manager; anonymous 401', async () => {
  const trainee = [
    ['GET', f.URL_VIEW],
    ['POST', f.URL_START],
    ['POST', f.urlSubmit(ZERO)],
    ['GET', f.URL_CERT],
  ] as const;
  const admin = [
    ['GET', f.urlAdminFinal(ZERO)],
    ['POST', f.urlReset(ZERO)],
    ['POST', f.urlRevoke(ZERO)],
  ] as const;
  for (const [method, url] of trainee) {
    for (const k of ['manager', 'admin', 'platform'] as const) {
      const res = await f.call(
        api,
        as(k),
        method,
        url,
        method === 'POST' ? { answers: [] } : undefined,
      );
      assert.equal(res.statusCode, 403, `${k} ${url}`);
    }
    assert.equal((await f.call(api, null, method, url)).statusCode, 401, url);
  }
  for (const [method, url] of admin) {
    for (const k of ['trainee', 'manager', 'platform'] as const) {
      const res = await f.call(
        api,
        as(k),
        method,
        url,
        method === 'POST' ? { reason: 'x' } : undefined,
      );
      assert.equal(res.statusCode, 403, `${k} ${url}`);
    }
    assert.equal((await f.call(api, null, method, url)).statusCode, 401, url);
  }
});

test('FR-03: another bank — its attempt, its trainee, its certificate are 404 to bank A, and nothing changes', async () => {
  const b = await f.trainee(dbs, h.BANK_B, 7);
  const { attempt } = await f.takeFinal(api, b, key, 50);
  const [cert] = await f.certRows(dbs);
  const a = await f.trainee(dbs, h.BANK_A, 7);
  const sub = await f.submit(api, a, attempt.id, { answers: [] });
  assert.equal(sub.statusCode, 404, "bank A's trainee submitting bank B's attempt");
  for (const [method, url, body] of [
    ['GET', f.urlAdminFinal(b.id), undefined],
    ['POST', f.urlReset(b.id), undefined],
    ['POST', f.urlRevoke(String(cert?.id)), { reason: 'x' }],
  ] as const) {
    const res = await f.call(api, as('admin'), method, url, body);
    assert.equal(res.statusCode, 404, url);
  }
  const [after] = await f.certRows(dbs);
  assert.equal(after?.revoked_at, null);
  assert.equal((await f.auditRows(dbs, 'final.reset')).length, 0);
  // and bank B's admin can act on it
  const ok = await f.call(api, as('adminB'), 'POST', f.urlRevoke(String(cert?.id)), {
    reason: 'x',
  });
  assert.equal(ok.statusCode, 200);
});

test("FR-03: another trainee's attempt in the same bank, malformed ids and non-trainees → 404", async () => {
  const one = await f.trainee(dbs, h.BANK_A, 7);
  const two = await f.trainee(dbs, h.BANK_A, 7);
  const { attempt } = await f.start(api, one);
  assert.equal((await f.submit(api, two, String(attempt?.id), { answers: [] })).statusCode, 404);
  assert.equal((await f.submit(api, one, 'not-a-uuid', { answers: [] })).statusCode, 404);
  for (const url of [
    f.urlAdminFinal('nope'),
    f.urlAdminFinal(ids.manager),
    f.urlAdminFinal(ZERO),
  ]) {
    assert.equal((await f.call(api, as('admin'), 'GET', url)).statusCode, 404, url);
  }
  for (const id of [ids.manager, ids.admin, 'x']) {
    assert.equal((await f.call(api, as('admin'), 'POST', f.urlReset(id))).statusCode, 404, id);
  }
  const revoke = await f.call(api, as('admin'), 'POST', f.urlRevoke('x'), { reason: 'x' });
  assert.equal(revoke.statusCode, 404);
  const none = await f.call(api, as('admin'), 'POST', f.urlRevoke(ZERO), { reason: 'x' });
  assert.equal(none.statusCode, 404);
});

test('FR-03: final_attempts, final_resets, certificates — tenant policy pinned, RLS forced, column grants only', async () => {
  for (const table of ['final_attempts', 'final_resets', 'certificates']) {
    const [pol] = await dbs.owner`
      select qual, with_check from pg_policies
      where tablename = ${table} and policyname = 'tenant_isolation'`;
    assert.deepEqual(pol, {
      qual: '(tenant_id = current_tenant_id())',
      with_check: '(tenant_id = current_tenant_id())',
    });
    const [rls] =
      await dbs.owner`select relforcerowsecurity as f from pg_class where relname = ${table}`;
    assert.equal(rls?.f, true, table);
    const [d] = await dbs.owner`select has_table_privilege('beh_app', ${table}, 'delete') as d,
                                       has_table_privilege('beh_app', ${table}, 'truncate') as t`;
    assert.deepEqual(d, { d: false, t: false }, table);
  }
  const cols = await dbs.owner`
    select table_name, column_name, privilege_type from information_schema.column_privileges
    where grantee = 'beh_app' and privilege_type = 'UPDATE'
      and table_name in ('final_attempts', 'certificates') order by 1, 2`;
  assert.deepEqual(
    cols.map((c) => `${c.table_name}.${c.column_name}`),
    [
      'certificates.revoke_reason',
      'certificates.revoked_at',
      'final_attempts.answers',
      'final_attempts.level',
      'final_attempts.score',
      'final_attempts.submitted_at',
    ],
  );
  const [serials] = await dbs.owner`
    select has_table_privilege('beh_app', 'certificate_serials', 'select') as s,
           has_table_privilege('beh_app', 'certificate_serials', 'update') as u`;
  assert.deepEqual(serials, { s: false, u: false });
});

test('FR-18/FR-19: the app cannot rewrite a submitted attempt or a certificate, nor revoke twice', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  const { attempt } = await f.takeFinal(api, t, key, 50);
  const [cert] = await f.certRows(dbs);
  const asApp = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(dbs.db, h.BANK_A, fn);
  await assert.rejects(
    asApp((tx) => tx`update final_attempts set score = 0, level = 'A2' where id = ${attempt.id}`),
    /submitted once/,
  );
  await assert.rejects(
    asApp((tx) => tx`update certificates set holder_name = 'X' where id = ${cert?.id}`),
    /permission denied/,
  );
  await assert.rejects(
    asApp((tx) => tx`delete from certificates`),
    /permission denied/,
  );
  await assert.rejects(
    asApp((tx) => tx`delete from final_attempts`),
    /permission denied/,
  );
  await asApp(
    (tx) => tx`update certificates set revoked_at = now(), revoke_reason = 'r'
                         where id = ${cert?.id}`,
  );
  await assert.rejects(
    asApp(
      (tx) => tx`update certificates set revoked_at = now(), revoke_reason = 'again'
                     where id = ${cert?.id}`,
    ),
    /only ever revoked, once/,
  );
  // a second certificate of the same trainee: the unique constraint
  await assert.rejects(
    asApp(
      (tx) => tx`insert into certificates (tenant_id, user_id, program, verify_token_hash,
                                               holder_name, level, attempt_id)
                     values (${h.BANK_A}, ${t.id}, 'banking-english', ${Buffer.alloc(32, 3)}, 'x',
                             'B1', ${attempt.id})`,
    ),
    (e: { constraint_name?: string }) => e.constraint_name === 'certificates_user_id_program_key',
  );
});

test('FR-20: certificate_verify returns public fields only, for the one hash asked; no session needed', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  await f.takeFinal(api, t, key, 50);
  const [cert] = await f.certRows(dbs);
  const rows = await dbs.db`select * from certificate_verify(${cert?.verify_token_hash})`;
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0] ?? {}).sort(), [
    'holder_name',
    'issued_at',
    'program',
    'revoked',
    'serial',
  ]);
  assert.equal((await dbs.db`select * from certificate_verify(${Buffer.alloc(32)})`).length, 0);
  // the app role still sees no certificate outside a bank transaction
  assert.equal((await dbs.db`select count(*)::int as n from certificates`)[0]?.n, 0);
});

test('FR-19: serials are sequential within the year and unique across banks', async () => {
  const serials: string[] = [];
  for (const bank of [h.BANK_A, h.BANK_B, h.BANK_A]) {
    const t = await f.trainee(dbs, bank, 7);
    const { sub } = await f.takeFinal(api, t, key, 50);
    serials.push(sub.json().certificate);
  }
  const nums = serials.map((s) => Number(s.slice(-6)));
  assert.deepEqual(
    nums.map((n) => n - (nums[0] as number)),
    [0, 1, 2],
  );
  assert.ok(serials.every((s) => s.startsWith('IC-BE-2026-')));
});
