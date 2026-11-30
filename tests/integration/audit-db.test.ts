// T-04 / FR-22 (critical): the audit log at the database level — append-only for every role,
// insert-only for the app role and only into its own bank, platform rows and reads only through
// the SECURITY DEFINER functions, which check the session.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import postgres, { type TransactionSql } from 'postgres';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as h from './helpers.ts';

const { USERS, BANK_A, BANK_B } = h;
const dbs = h.openDbs();
const { db, owner } = dbs;
const clock = Date.now();
let ids: Record<h.UserKey, string>;

before(() => h.prepare(dbs));
beforeEach(async () => {
  await h.reset(dbs);
  ids = await h.seed(dbs);
});
after(async () => {
  await h.reset(dbs);
  await db.end();
  await owner.end();
});

const session = (key: h.UserKey) =>
  h.insertSession(dbs, { id: ids[key], bank: USERS[key].bank }, clock);
const insertA = (tx: TransactionSql, tenant: string | null = BANK_A) =>
  tx`insert into audit_log (tenant_id, actor_id, action, ip) values (${tenant}, ${ids.admin}, 'user.create', '10.0.0.1')`;
const auditRows = () =>
  h.unrestricted(dbs, ['audit_log'], (tx) => tx`select * from audit_log order by id`);

/** Every GUC an attacker on the app connection could set to try to widen access. */
async function forge(tx: TransactionSql, token: string) {
  await tx`select set_config('app.tenant_id', ${BANK_A}, true),
                  set_config('app.audit_reader', 'on', true),
                  set_config('app.session_id', ${h.sha256(token).toString('hex')}, true),
                  set_config('app.session_user', ${ids.platform}, true)`;
}

test('FR-22: the app role holds no privilege at all on audit_log (005, T-04 review)', async () => {
  const [t] = await owner`select count(*)::int as n from information_schema.role_table_grants
    where grantee = 'beh_app' and table_name = 'audit_log'`;
  const [c] = await owner`select count(*)::int as n from information_schema.column_privileges
    where grantee = 'beh_app' and table_name = 'audit_log'`;
  assert.deepEqual([t?.n, c?.n], [0, 0]);
});

const now = new Date(clock);
/** A bank row through audit_bank() (005), the app's only way to write one. */
const bankCall = async (action: string, target: string | null = null, meta = '{}') =>
  db`select audit_bank(${h.sha256(await session('admin'))}, ${now}, ${action}, ${target},
                       '10.0.0.1', ${meta}::text::jsonb)`;

// An explicit id is refused by the identity column before the privilege check, either is a denial.
const DENIED: Array<[string, (tx: TransactionSql) => Promise<unknown>]> = [
  ['UPDATE', (tx) => tx`update audit_log set action = 'user.update'`],
  ['DELETE', (tx) => tx`delete from audit_log`],
  ['TRUNCATE', (tx) => tx`truncate audit_log`],
  ['SELECT', (tx) => tx`select * from audit_log`],
  [
    'INSERT id',
    (tx) => tx`insert into audit_log (id, tenant_id, action) values (1, ${BANK_A}, 'user.create')`,
  ],
  [
    'INSERT at',
    (tx) =>
      tx`insert into audit_log (tenant_id, action, at) values (${BANK_A}, 'user.create', now() - interval '2 years')`,
  ],
];
for (const [label, run] of DENIED) {
  for (const forged of [false, true]) {
    test(`FR-22: the app role cannot ${label} audit_log${forged ? ' even with forged settings' : ''}`, async () => {
      await withTenant(owner, BANK_A, (tx) => insertA(tx));
      const token = await session('platform');
      await assert.rejects(
        withTenant(db, BANK_A, async (tx) => {
          if (forged) await forge(tx, token);
          return run(tx);
        }),
        /permission denied|non-DEFAULT value/,
      );
      assert.equal((await auditRows()).length, 1);
    });
  }
}

test('FR-22: since 005 the app role cannot insert directly for any bank, or none (T-04 review)', async () => {
  for (const [scope, tenant] of [
    [BANK_A, BANK_A],
    [BANK_A, BANK_B],
    [BANK_A, null],
  ] as const) {
    await assert.rejects(
      withTenant(db, scope, (tx) => insertA(tx, tenant)),
      /permission denied/,
    );
  }
  await assert.rejects(
    db`insert into audit_log (tenant_id, action) values (null, 'user.create')`,
    /permission denied/,
  );
  assert.equal((await auditRows()).length, 0);
});

test('FR-22: append-only even for the table owner — UPDATE, DELETE and TRUNCATE raise', async () => {
  await withTenant(owner, BANK_A, (tx) => insertA(tx));
  for (const run of [
    (tx: TransactionSql) => tx`update audit_log set action = 'user.update'`,
    (tx: TransactionSql) => tx`delete from audit_log`,
    (tx: TransactionSql) => tx`truncate audit_log`,
  ]) {
    await assert.rejects(h.unrestricted(dbs, ['audit_log'], run), /append-only/);
  }
  assert.equal((await auditRows()).length, 1);
});

const BAD: Array<[string, string, string | null, string]> = [
  ['action without a dot', 'login', null, '{}'],
  ['action in upper case', 'User.Create', null, '{}'],
  ['action with injection', "user.create'; drop table users; --", null, '{}'],
  ['empty target', 'user.create', '', '{}'],
  ['target of 101 chars', 'user.create', 'x'.repeat(101), '{}'],
  ['meta that is an array', 'user.create', null, '[]'],
  ['meta over 1024 bytes', 'user.create', null, JSON.stringify({ k: 'x'.repeat(1020) })],
];
for (const [label, action, target, meta] of BAD) {
  test(`FR-22: the database refuses ${label}`, async () => {
    await assert.rejects(bankCall(action, target, meta), /check constraint/);
  });
}

test('FR-22: target of 100 chars and meta of 1024 bytes are the accepted maxima', async () => {
  // jsonb prints {"k": "…"}: 9 bytes around the value.
  const meta = JSON.stringify({ k: 'x'.repeat(1024 - 9) });
  await bankCall('user.create', 'x'.repeat(100), meta);
  const [row] = await h.unrestricted(
    dbs,
    ['audit_log'],
    (tx) => tx`select octet_length(meta::text) as n,
    char_length(target) as t from audit_log`,
  );
  assert.deepEqual({ ...row }, { n: 1024, t: 100 });
});

const platformCall = (token: string | Buffer) =>
  db`select audit_platform(${typeof token === 'string' ? h.sha256(token) : token}, ${now},
                           'tenant.create', ${`tenant:${BANK_B}`}, '10.0.0.9', '{}'::jsonb)`;

test('FR-22: audit_platform writes a no-bank row whose actor is the platform admin session user', async () => {
  await platformCall(await session('platform'));
  const [row] = await auditRows();
  assert.equal(row?.tenant_id, null);
  assert.equal(row?.actor_id, ids.platform);
  assert.equal(row?.action, 'tenant.create');
});

test('FR-22: audit_platform refuses bank sessions and unknown sessions (no row written)', async () => {
  for (const token of [await session('admin'), await session('trainee'), randomBytes(32)]) {
    await assert.rejects(platformCall(token), /platform admin session required/);
  }
  assert.equal((await auditRows()).length, 0);
});

const listCall = (token: string | Buffer) =>
  db`select * from audit_list(${typeof token === 'string' ? h.sha256(token) : token}, null, 10, null, null, ${now})`;

test('FR-22: audit_list serves a platform admin and refuses bank, unknown and disabled sessions', async () => {
  await withTenant(owner, BANK_A, (tx) => insertA(tx));
  const token = await session('platform');
  assert.equal((await listCall(token)).length, 1);
  for (const bad of [await session('admin'), await session('adminB'), randomBytes(32)]) {
    await assert.rejects(listCall(bad), /platform admin session required/);
  }
  // A disabled platform admin: the disable trigger already revoked the session; re-insert one.
  await h.unrestricted(
    dbs,
    ['users'],
    (tx) => tx`update users set active = false where id = ${ids.platform}`,
  );
  await assert.rejects(listCall(await session('platform')), /platform admin session required/);
});

test('FR-22: audit_list settings do not outlive the call on a pooled connection', async () => {
  const token = await session('platform');
  const single = postgres(h.appUrl, { max: 1 });
  try {
    await single`select * from audit_list(${h.sha256(token)}, null, 5, null, null, ${now})`;
    const [s] = await single`select current_setting('app.audit_reader', true) as r,
      current_setting('app.session_id', true) as s, current_setting('app.session_user', true) as u`;
    assert.ok(!s?.r && !s?.s && !s?.u, JSON.stringify(s));
  } finally {
    await single.end();
  }
});

test('FR-22/FR-23: audit_log and privacy_acks have RLS forced and the standard tenant policy', async () => {
  const rows = await owner`select c.relname, c.relforcerowsecurity as forced, p.qual, p.with_check
    from pg_class c join pg_policies p on p.tablename = c.relname and p.policyname = 'tenant_isolation'
    where c.relname in ('audit_log', 'privacy_acks') order by 1`;
  assert.equal(rows.length, 2);
  for (const r of rows) {
    assert.equal(r.forced, true);
    assert.equal(r.qual, '(tenant_id = current_tenant_id())');
    assert.equal(r.with_check, '(tenant_id = current_tenant_id())');
  }
});

test('FR-22: stress — 200 concurrent appends from two banks land in their own bank only', async () => {
  const sids = [h.sha256(await session('admin')), h.sha256(await session('adminB'))];
  await Promise.all(
    Array.from(
      { length: 200 },
      (_, i) => db`select audit_bank(${sids[i % 2] ?? null}, ${now}, 'report.export', ${`n:${i}`},
                                     null, '{}'::jsonb)`,
    ),
  );
  const rows = await auditRows();
  assert.equal(rows.length, 200);
  for (const r of rows) {
    const i = Number(String(r.target).slice(2));
    assert.equal(r.tenant_id, i % 2 ? BANK_B : BANK_A);
  }
});
