// T-01 / FR-03 (critical): tenant isolation at the database level.
// Worst-case note: tenants has three ranged inputs (slug length, name_ar length, seat_limit)
// checked by independent constraints, so the robust worst case (7^3 = 343) runs on those three;
// name_en, branch name and the user fields get robust boundary values (6n+1) on their own.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import fc from 'fast-check';
import postgres, { type Sql, type TransactionSql } from 'postgres';
import { migrate } from '../../apps/server/src/db/migrate.ts';
import { withTenant } from '../../apps/server/src/db/tenant.ts';

const appUrl = process.env.TEST_DATABASE_URL ?? '';
const ownerUrl = process.env.TEST_MIGRATION_DATABASE_URL ?? '';
const app = postgres(appUrl, { max: 10 });
const owner = postgres(ownerUrl, { onnotice: () => undefined });
const TABLES = ['tenants', 'branches', 'users', 'branch_managers', 'sessions'] as const;
// Since T-03 the app role has no privilege on sessions (lookups go through SECURITY DEFINER functions).
const APP_TABLES = TABLES.filter((t) => t !== 'sessions');

before(async () => {
  assert.ok(appUrl && ownerUrl, 'TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL are required');
  // Guard: these tests truncate tables, so they must only ever run against a *_test database.
  for (const sql of [owner, app]) {
    const [db] = await sql`select current_database() as name`;
    assert.match(String(db?.name), /_test$/, 'tests must run against a *_test database');
  }
  await migrate(ownerUrl);
});
beforeEach(() => truncate());
after(async () => {
  await truncate();
  await app.end();
  await owner.end();
});

async function truncate() {
  await owner`truncate branch_managers, users, branches, tenants cascade`;
}

interface Bank {
  id: string;
  branches: string[];
  users: string[];
  managers: number;
}

// Banks are created by the platform path (owner role here); the app role cannot insert tenants.
// Branches, users and one branch manager are then written through `sql` (usually the app role).
async function createBank(sql: Sql, branchCount = 2, userCount = 3): Promise<Bank> {
  const id = randomUUID();
  await withTenant(
    owner,
    id,
    (tx) => tx`insert into tenants (id, slug, name_ar, name_en, seat_limit)
               values (${id}, ${`bank-${id.slice(0, 8)}`}, 'بنك تجريبي', 'Test Bank', 100)`,
  );
  return withTenant(sql, id, async (tx) => {
    const branches: string[] = [];
    for (let i = 0; i < branchCount; i++) {
      const [b] = await tx`insert into branches (tenant_id, name) values (${id}, ${`فرع ${i + 1}`})
                           returning id`;
      branches.push(String(b?.id));
    }
    const users: string[] = [];
    for (let i = 0; i < userCount; i++) {
      const branch = branches[i % Math.max(branches.length, 1)] ?? null;
      const [u] = await tx`insert into users (tenant_id, email, full_name, role, branch_id)
        values (${id}, ${`${randomUUID()}@bank.test`}, 'موظف', ${branch ? 'trainee' : 'bank_admin'}, ${branch})
        returning id`;
      users.push(String(u?.id));
    }
    let managers = 0;
    if (branches[0]) {
      const [m] = await tx`insert into users (tenant_id, email, full_name, role)
        values (${id}, ${`${randomUUID()}@bank.test`}, 'مدير فرع', 'manager') returning id`;
      users.push(String(m?.id));
      await tx`insert into branch_managers (user_id, branch_id, tenant_id)
               values (${String(m?.id)}, ${branches[0]}, ${id})`;
      managers = 1;
    }
    return { id, branches, users, managers };
  });
}

async function countAll(tx: Sql | TransactionSql) {
  const out: Record<string, number> = {};
  for (const t of APP_TABLES) {
    const [r] = await tx`select count(*)::int as n from ${tx(t)}`;
    out[t] = r?.n ?? -1;
  }
  return out;
}

test('FR-03: with no tenant set, the app role sees no rows in any tenant table', async () => {
  await createBank(owner);
  await createBank(owner);
  assert.deepEqual(await countAll(app), {
    tenants: 0,
    branches: 0,
    users: 0,
    branch_managers: 0,
  });
});

test('FR-03: a query with no tenant condition returns only the current bank rows', async () => {
  const a = await createBank(app, 2, 3);
  const b = await createBank(app, 3, 5);
  for (const bank of [a, b]) {
    await withTenant(app, bank.id, async (tx) => {
      const users = await tx`select id, tenant_id from users`;
      const branches = await tx`select id, tenant_id from branches`;
      const tenants = await tx`select id from tenants`;
      const managers = await tx`select tenant_id from branch_managers`;
      assert.equal(managers.length, bank.managers);
      assert.ok(managers.every((m) => m.tenant_id === bank.id));
      assert.deepEqual(users.map((u) => u.id).sort(), [...bank.users].sort());
      assert.deepEqual(branches.map((x) => x.id).sort(), [...bank.branches].sort());
      assert.deepEqual(
        tenants.map((t) => t.id),
        [bank.id],
      );
    });
  }
});

test('FR-03: property — for any set of banks, each bank sees exactly its own rows', async () => {
  const shape = fc.array(
    fc.record({ branches: fc.integer({ min: 0, max: 3 }), users: fc.integer({ min: 0, max: 4 }) }),
    { minLength: 2, maxLength: 4 },
  );
  await fc.assert(
    fc.asyncProperty(shape, async (banks) => {
      await truncate();
      const created: Bank[] = [];
      for (const s of banks) created.push(await createBank(app, s.branches, s.users));
      for (const bank of created) {
        await withTenant(app, bank.id, async (tx) => {
          const users = await tx`select tenant_id from users`;
          const branches = await tx`select tenant_id from branches`;
          const managers = await tx`select tenant_id from branch_managers`;
          assert.equal(users.length, bank.users.length);
          assert.equal(branches.length, bank.branches.length);
          assert.equal(managers.length, bank.managers);
          assert.ok([...users, ...branches, ...managers].every((r) => r.tenant_id === bank.id));
        });
      }
    }),
    { numRuns: 15 },
  );
});

test('FR-03: writing rows for another bank is rejected by the policy', async () => {
  const a = await createBank(app);
  const b = await createBank(app);
  await assert.rejects(
    withTenant(
      app,
      a.id,
      (tx) => tx`insert into branches (tenant_id, name) values (${b.id}, 'فرع دخيل')`,
    ),
    /row-level security/,
  );
  await assert.rejects(
    withTenant(
      app,
      a.id,
      (tx) => tx`update users set tenant_id = ${b.id} where id = ${a.users[0] ?? ''}`,
    ),
    /row-level security/,
  );
});

test('FR-03: updating or deleting another bank rows by id affects nothing', async () => {
  const a = await createBank(app);
  const b = await createBank(app);
  await withTenant(app, a.id, async (tx) => {
    const upd = await tx`update users set full_name = 'مخترق' where id = ${b.users[0] ?? ''}`;
    assert.equal(upd.count, 0);
    const tUpd = await tx`update tenants set name_en = 'Hijacked' where id = ${b.id}`;
    assert.equal(tUpd.count, 0);
    const del = await tx`delete from branch_managers where tenant_id = ${b.id}`;
    assert.equal(del.count, 0);
  });
  await withTenant(app, b.id, async (tx) => {
    const [u] = await tx`select full_name from users where id = ${b.users[0] ?? ''}`;
    assert.equal(u?.full_name, 'موظف');
    const [t] = await tx`select name_en from tenants`;
    assert.equal(t?.name_en, 'Test Bank');
    const [m] = await tx`select count(*)::int as n from branch_managers`;
    assert.equal(m?.n, b.managers);
  });
});

test('FR-03: the app role cannot delete users, branches or tenants at all', async () => {
  const a = await createBank(app);
  for (const t of ['users', 'branches', 'tenants'] as const) {
    await assert.rejects(
      withTenant(app, a.id, (tx) => tx`delete from ${tx(t)}`),
      /permission denied/,
    );
  }
});

test('FR-03: a user or manager cannot be linked to a branch of another bank', async () => {
  const a = await createBank(app);
  const b = await createBank(app);
  await assert.rejects(
    withTenant(
      app,
      a.id,
      (tx) => tx`insert into users (tenant_id, email, full_name, role, branch_id)
         values (${a.id}, 'cross@bank.test', 'موظف', 'trainee', ${b.branches[0] ?? ''})`,
    ),
    /foreign key/,
  );
  await assert.rejects(
    withTenant(
      app,
      a.id,
      (tx) => tx`insert into branch_managers (user_id, branch_id, tenant_id)
         values (${a.users[0] ?? ''}, ${b.branches[0] ?? ''}, ${a.id})`,
    ),
    /foreign key/,
  );
});

test('FR-03: the tenant setting does not leak to the next query on a pooled connection', async () => {
  const a = await createBank(app);
  await withTenant(app, a.id, async (tx) => {
    assert.equal((await countAll(tx)).users, a.users.length);
  });
  const single = postgres(appUrl, { max: 1 });
  try {
    await withTenant(single, a.id, async () => undefined);
    assert.deepEqual(await countAll(single), {
      tenants: 0,
      branches: 0,
      users: 0,
      branch_managers: 0,
    });
  } finally {
    await single.end();
  }
});

test('FR-03: stress — 200 interleaved transactions for two banks never see each other', async () => {
  const banks = [await createBank(app, 1, 2), await createBank(app, 2, 4)];
  const runs = Array.from({ length: 200 }, (_, i) => banks[i % 2] as Bank);
  const results = await Promise.all(
    runs.map((bank) =>
      withTenant(app, bank.id, async (tx) => {
        const rows = await tx`select tenant_id from users`;
        return rows.length === bank.users.length && rows.every((r) => r.tenant_id === bank.id);
      }),
    ),
  );
  assert.ok(results.every(Boolean));
});

test('FR-03: every table with a tenant_id column has RLS enabled and forced', async () => {
  const rows = await owner`
    select c.relname, c.relrowsecurity, c.relforcerowsecurity
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r'
      and (exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id')
           or c.relname = 'tenants')`;
  assert.ok(rows.length >= TABLES.length);
  for (const r of rows) {
    assert.equal(r.relrowsecurity, true, `${r.relname} RLS enabled`);
    assert.equal(r.relforcerowsecurity, true, `${r.relname} RLS forced`);
  }
});

test('FR-03: every tenant policy filters reads and writes by current_tenant_id()', async () => {
  const rows = await owner`
    select tablename, cmd, permissive, qual, with_check from pg_policies
    where schemaname = 'public' and tablename in ${owner(TABLES)}
      and policyname = 'tenant_isolation'`;
  assert.equal(rows.length, TABLES.length);
  for (const r of rows) {
    const key = r.tablename === 'tenants' ? 'id' : 'tenant_id';
    const expected = `(${key} = current_tenant_id())`;
    assert.equal(r.cmd, 'ALL', r.tablename);
    assert.equal(r.permissive, 'PERMISSIVE', r.tablename);
    assert.equal(r.qual, expected, `${r.tablename} USING`);
    assert.equal(r.with_check, expected, `${r.tablename} WITH CHECK`);
  }
});

// T-08 / FR-08: placement attempts carry a bank like every tenant table; the app role may read
// and insert only (no update or delete, so a stored score never changes).
test('FR-03/FR-08: placement_attempts — tenant_isolation pinned, RLS forced, select/insert only', async () => {
  const [pol] = await owner`
    select cmd, permissive, roles::text[] as roles, qual, with_check from pg_policies
    where schemaname = 'public' and tablename = 'placement_attempts'
      and policyname = 'tenant_isolation'`;
  assert.deepEqual(pol, {
    cmd: 'ALL',
    permissive: 'PERMISSIVE',
    roles: ['public'],
    qual: '(tenant_id = current_tenant_id())',
    with_check: '(tenant_id = current_tenant_id())',
  });
  const [rls] = await owner`select relrowsecurity, relforcerowsecurity from pg_class
                            where oid = 'public.placement_attempts'::regclass`;
  assert.deepEqual(rls, { relrowsecurity: true, relforcerowsecurity: true });
  const grants = await owner`select privilege_type from information_schema.role_table_grants
    where table_name = 'placement_attempts' and grantee = 'beh_app' order by privilege_type`;
  assert.deepEqual(
    grants.map((g) => g.privilege_type),
    ['INSERT', 'SELECT'],
  );
});

// T-09 / FR-09: quiz attempts and unit completions carry a bank; the app role may read and insert
// only, so a stored attempt never changes and a completion is never removed.
for (const table of ['quiz_attempts', 'unit_completions']) {
  test(`FR-03/FR-09: ${table} — tenant_isolation pinned, RLS forced, select/insert only`, async () => {
    const pols = await owner`
      select policyname, cmd, permissive, roles::text[] as roles, qual, with_check from pg_policies
      where schemaname = 'public' and tablename = ${table}
        and policyname <> 'ops_read'`; // owner-job read: pinned below (T-26)
    assert.deepEqual(
      [...pols],
      [
        {
          policyname: 'tenant_isolation',
          cmd: 'ALL',
          permissive: 'PERMISSIVE',
          roles: ['public'],
          qual: '(tenant_id = current_tenant_id())',
          with_check: '(tenant_id = current_tenant_id())',
        },
      ],
    );
    const [rls] = await owner`select relrowsecurity, relforcerowsecurity from pg_class
                              where oid = ${`public.${table}`}::regclass`;
    assert.deepEqual(rls, { relrowsecurity: true, relforcerowsecurity: true });
    const grants = await owner`select privilege_type from information_schema.role_table_grants
      where table_name = ${table} and grantee = 'beh_app' order by privilege_type`;
    assert.deepEqual(
      grants.map((g) => g.privilege_type),
      ['INSERT', 'SELECT'],
    );
  });
}

// T-10 / FR-10 and T-11 / FR-11: vocabulary boxes and simulator attempts carry a bank. Attempts
// are select/insert only (never changed or removed); a box may be updated, but only its `box` and
// `reviewed_at` columns, so a row can never move to another user or bank.
for (const [table, fr, columns] of [
  ['vocab_boxes', 'FR-10', ['box', 'reviewed_at']],
  ['scenario_attempts', 'FR-11', []],
  ['scenario_runs', 'FR-11', ['status']],
  ['scenario_run_picks', 'FR-11', []],
] as const) {
  test(`FR-03/${fr}: ${table} — tenant_isolation pinned, RLS forced, minimal grants`, async () => {
    const pols = await owner`
      select policyname, cmd, permissive, roles::text[] as roles, qual, with_check from pg_policies
      where schemaname = 'public' and tablename = ${table}
        and policyname <> 'ops_read'`; // owner-job read: pinned below (T-26)
    assert.deepEqual(
      [...pols],
      [
        {
          policyname: 'tenant_isolation',
          cmd: 'ALL',
          permissive: 'PERMISSIVE',
          roles: ['public'],
          qual: '(tenant_id = current_tenant_id())',
          with_check: '(tenant_id = current_tenant_id())',
        },
      ],
    );
    const [rls] = await owner`select relrowsecurity, relforcerowsecurity from pg_class
                              where oid = ${`public.${table}`}::regclass`;
    assert.deepEqual(rls, { relrowsecurity: true, relforcerowsecurity: true });
    const grants = await owner`select privilege_type from information_schema.role_table_grants
      where table_name = ${table} and grantee = 'beh_app' order by privilege_type`;
    assert.deepEqual(
      grants.map((g) => g.privilege_type),
      ['INSERT', 'SELECT'],
    );
    const updatable = await owner`select column_name from information_schema.column_privileges
      where table_name = ${table} and grantee = 'beh_app' and privilege_type = 'UPDATE'
      order by column_name`;
    assert.deepEqual(
      updatable.map((c) => c.column_name),
      [...columns],
    );
  });
}

// Every extra policy widens what the app role can see, so the full set is pinned here and any new
// one fails this test until it is reviewed. Login policies only ever match one email or one IP,
// and apply only to the owner role that runs the SECURITY DEFINER auth functions, never beh_app.
test('FR-01/FR-03: the only policies besides tenant_isolation are the reviewed login policies', async () => {
  const roles = await owner`
    select distinct roles::text[] as roles from pg_policies
    where schemaname = 'public' and policyname <> 'tenant_isolation'`;
  assert.deepEqual(
    roles.map((r) => r.roles),
    [['beh_owner']],
  );
  const rows = await owner`
    select tablename, policyname, cmd, qual, with_check from pg_policies
    where schemaname = 'public' and policyname not in ('tenant_isolation', 'ops_read')
    order by tablename collate "C", policyname collate "C"`;
  const purge = { qual: '(created_at < current_purge_before())', with_check: null };
  // T-26: the owner job's direct session (ops_session(), 023) deletes expired rows.
  const ops = { policyname: 'ops_purge', qual: 'ops_session()', with_check: null };
  assert.deepEqual(
    rows.map((r) => ({ ...r })),
    [
      // T-04: only the owner (inside the reviewed SECURITY DEFINER functions) appends rows without a
      // bank, and reads only while audit_list() has checked a platform admin session.
      {
        tablename: 'audit_log',
        policyname: 'owner_append',
        cmd: 'INSERT',
        qual: null,
        with_check: 'true',
      },
      {
        tablename: 'audit_log',
        policyname: 'platform_read',
        cmd: 'SELECT',
        qual: "(current_setting('app.audit_reader'::text, true) = 'on'::text)",
        with_check: null,
      },
      // T-26: the sign-in function counts repeated failures of the one address it verifies.
      {
        tablename: 'audit_login_bursts',
        policyname: 'login_email',
        cmd: 'ALL',
        qual: '(email_hash = login_email_hash(current_login_email()))',
        with_check: '(email_hash = login_email_hash(current_login_email()))',
      },
      { ...ops, tablename: 'audit_login_bursts', cmd: 'ALL' },
      { ...ops, tablename: 'certificates', cmd: 'DELETE' },
      // T-20: only certificate_verify() (016) reads one certificate, by the token hash it sets.
      {
        tablename: 'certificates',
        policyname: 'verify_lookup',
        cmd: 'SELECT',
        qual: "(verify_token_hash = decode(NULLIF(current_setting('app.verify_hash'::text, true), ''::text), 'hex'::text))",
        with_check: null,
      },
      // T-15/T-16 review: only imports_sweep() (014) lists lapsed previews across banks.
      {
        tablename: 'imports',
        policyname: 'import_sweep',
        cmd: 'SELECT',
        qual: "(current_setting('app.import_sweep'::text, true) = 'on'::text)",
        with_check: null,
      },
      {
        tablename: 'otp_challenges',
        policyname: 'login_email',
        cmd: 'ALL',
        qual: '(email = current_login_email())',
        with_check: '(email = current_login_email())',
      },
      {
        tablename: 'otp_challenges',
        policyname: 'login_ip',
        cmd: 'SELECT',
        qual: '(requested_ip = current_login_ip())',
        with_check: null,
      },
      { ...ops, tablename: 'otp_challenges', cmd: 'DELETE' },
      // T-03: cleanup may only see/delete rows older than the cutoff.
      { ...purge, tablename: 'otp_challenges', policyname: 'purge', cmd: 'DELETE' },
      { ...purge, tablename: 'otp_challenges', policyname: 'purge_read', cmd: 'SELECT' },
      {
        tablename: 'otp_verify_hits',
        policyname: 'login_ip',
        cmd: 'ALL',
        qual: '(ip = current_login_ip())',
        with_check: '(ip = current_login_ip())',
      },
      { ...ops, tablename: 'otp_verify_hits', cmd: 'DELETE' },
      { ...purge, tablename: 'otp_verify_hits', policyname: 'purge', cmd: 'DELETE' },
      { ...purge, tablename: 'otp_verify_hits', policyname: 'purge_read', cmd: 'SELECT' },
      // T-05: an acknowledgement is read and written only for the session user, with their bank.
      {
        tablename: 'privacy_acks',
        policyname: 'session_ack',
        cmd: 'INSERT',
        qual: null,
        with_check: `((user_id = current_session_user()) AND (NOT (tenant_id IS DISTINCT FROM ( SELECT u.tenant_id
   FROM users u
  WHERE (u.id = current_session_user())))))`,
      },
      {
        tablename: 'privacy_acks',
        policyname: 'session_lookup',
        cmd: 'SELECT',
        qual: '(user_id = current_session_user())',
        with_check: null,
      },
      {
        tablename: 'sessions',
        policyname: 'login_insert',
        cmd: 'INSERT',
        qual: null,
        with_check: `(EXISTS ( SELECT 1
   FROM users u
  WHERE ((u.id = sessions.user_id) AND (NOT (u.tenant_id IS DISTINCT FROM sessions.tenant_id)) AND (u.email = current_login_email()))))`,
      },
      // T-03: session lookup/touch/revoke match one session id or one user id only.
      {
        tablename: 'sessions',
        policyname: 'session_lookup',
        cmd: 'SELECT',
        qual: '((id = current_session_id()) OR (user_id = current_session_user()))',
        with_check: null,
      },
      {
        tablename: 'sessions',
        policyname: 'session_revoke',
        cmd: 'DELETE',
        qual: '((id = current_session_id()) OR (user_id = current_session_user()))',
        with_check: null,
      },
      {
        tablename: 'sessions',
        policyname: 'session_touch',
        cmd: 'UPDATE',
        qual: '(id = current_session_id())',
        with_check: '(id = current_session_id())',
      },
      {
        tablename: 'tenants',
        policyname: 'login_lookup',
        cmd: 'SELECT',
        qual: `(id = ( SELECT u.tenant_id
   FROM users u
  WHERE (u.email = current_login_email())))`,
        with_check: null,
      },
      // T-13: the bank list, read only inside platform_tenant_list() after it checked a platform
      // admin session (011); counts per bank still go through tenant_isolation.
      {
        tablename: 'tenants',
        policyname: 'platform_read',
        cmd: 'SELECT',
        qual: "(current_setting('app.platform_reader'::text, true) = 'on'::text)",
        with_check: null,
      },
      {
        tablename: 'tenants',
        policyname: 'session_lookup',
        cmd: 'SELECT',
        qual: `(id = ( SELECT u.tenant_id
   FROM users u
  WHERE (u.id = current_session_user())))`,
        with_check: null,
      },
      {
        tablename: 'users',
        policyname: 'login_lookup',
        cmd: 'SELECT',
        qual: '(email = current_login_email())',
        with_check: null,
      },
      {
        tablename: 'users',
        policyname: 'session_lookup',
        cmd: 'SELECT',
        qual: '(id = current_session_user())',
        with_check: null,
      },
    ],
  );
});

// T-26: the owner jobs (backup, retention) read every forced table in their own session only; the
// backup refuses to start while one lacks this policy, so none is dumped half-empty.
test('NFR-08/FR-03: every forced-RLS table has exactly one ops_read — owner, SELECT, ops_session()', async () => {
  const rows = await owner`
    select c.relname, p.cmd, p.roles::text[] as roles, p.qual, p.with_check
    from pg_class c left join pg_policies p
      on p.schemaname = 'public' and p.tablename = c.relname and p.policyname = 'ops_read'
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
      and c.relrowsecurity and c.relforcerowsecurity`;
  assert.ok(rows.length >= TABLES.length + 2);
  for (const r of rows) {
    const { relname, ...pol } = r;
    assert.deepEqual(
      pol,
      { cmd: 'SELECT', roles: ['beh_owner'], qual: 'ops_session()', with_check: null },
      relname,
    );
  }
  const [orphan] = await owner`select count(*)::int as n from pg_policies p
    join pg_class c on c.relname = p.tablename and c.relnamespace = 'public'::regnamespace
    where p.policyname = 'ops_read' and not (c.relrowsecurity and c.relforcerowsecurity)`;
  assert.equal(orphan?.n, 0);
});

test('FR-03: neither database role is a superuser or can bypass RLS', async () => {
  for (const sql of [app, owner]) {
    const [r] = await sql`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`;
    assert.equal(r?.rolsuper, false);
    assert.equal(r?.rolbypassrls, false);
  }
});

test('FR-04: the app role cannot create banks or change seats, status or slug', async () => {
  const a = await createBank(app, 0, 0);
  const id = randomUUID();
  await assert.rejects(
    withTenant(
      app,
      id,
      (tx) => tx`insert into tenants (id, slug, name_ar, name_en, seat_limit)
                 values (${id}, 'self-made', 'بنك', 'Bank', 10)`,
    ),
    /permission denied/,
  );
  for (const change of ['seat_limit = 100000', 'active = true', "slug = 'renamed'"]) {
    await assert.rejects(
      withTenant(app, a.id, (tx) => tx.unsafe(`update tenants set ${change}`)),
      /permission denied/,
      change,
    );
  }
});

// --- Input constraints (SRS FR-04, FR-05, FR-06) ---

async function accepts(
  tenantId: string,
  run: (tx: TransactionSql) => Promise<unknown>,
  sql: Sql = app,
) {
  try {
    await withTenant(sql, tenantId, async (tx) => {
      await run(tx);
      throw new Rollback();
    });
  } catch (e) {
    if (e instanceof Rollback) return true;
    if (/violates check constraint/.test(String(e))) return false;
    throw e;
  }
  return true;
}
class Rollback extends Error {}

const len7 = (min: number, max: number) => [
  min - 1,
  min,
  min + 1,
  Math.floor((min + max) / 2),
  max - 1,
  max,
  max + 1,
];

test('FR-04: tenant robust worst case (7^3) over slug length, name_ar length and seat_limit', async () => {
  let i = 0;
  for (const slugLen of len7(3, 40)) {
    for (const nameLen of len7(2, 120)) {
      for (const seats of len7(1, 100000)) {
        const id = randomUUID();
        const slug = `s${(i++).toString(36)}`.padEnd(slugLen, '-').slice(0, slugLen);
        const expected =
          slugLen >= 3 &&
          slugLen <= 40 &&
          nameLen >= 2 &&
          nameLen <= 120 &&
          seats >= 1 &&
          seats <= 100000;
        const ok = await accepts(
          id,
          (tx) => tx`insert into tenants (id, slug, name_ar, name_en, seat_limit)
                     values (${id}, ${slug}, ${'ب'.repeat(nameLen)}, 'Bank', ${seats})`,
          owner,
        );
        assert.equal(ok, expected, `slug=${slugLen} name_ar=${nameLen} seats=${seats}`);
      }
    }
  }
});

test('FR-04: tenant slug format — equivalence classes', async () => {
  const cases: Array<[string, boolean]> = [
    ['riyad-bank', true],
    ['bank-01', true],
    ['Bank', false],
    ['my bank', false],
    ['my_bank', false],
    ['بنك-الرياض', false],
    ['bank-🏦', false],
    ["x'; drop table users; --", false],
  ];
  for (const [slug, expected] of cases) {
    const id = randomUUID();
    const ok = await accepts(
      id,
      (tx) => tx`insert into tenants (id, slug, name_ar, name_en, seat_limit)
                 values (${id}, ${slug}, 'بنك', 'Bank', 10)`,
      owner,
    );
    assert.equal(ok, expected, slug);
  }
});

test('FR-04/05/06: robust boundary values for name_en, branch name/code and user fields', async () => {
  const bank = await createBank(app, 1, 0);
  const branch = bank.branches[0] ?? '';
  const checks: Array<
    [string, number[], number, number, (n: number) => (tx: TransactionSql) => Promise<unknown>]
  > = [
    [
      'name_en',
      len7(2, 120),
      2,
      120,
      (n) => (tx) => tx`update tenants set name_en = ${'a'.repeat(n)}`,
    ],
    [
      'branch name',
      len7(2, 120),
      2,
      120,
      (n) => (tx) =>
        tx`insert into branches (tenant_id, name) values (${bank.id}, ${'ف'.repeat(n)})`,
    ],
    [
      'branch code',
      len7(1, 20),
      1,
      20,
      (n) => (tx) =>
        tx`insert into branches (tenant_id, name, code) values (${bank.id}, 'فرع رمز', ${'C'.repeat(n)})`,
    ],
    [
      'full_name',
      len7(2, 100),
      2,
      100,
      (n) => (tx) =>
        tx`insert into users (tenant_id, email, full_name, role, branch_id)
         values (${bank.id}, ${`${randomUUID()}@b.test`}, ${'م'.repeat(n)}, 'trainee', ${branch})`,
    ],
    [
      'employee_no',
      len7(1, 30),
      1,
      30,
      (n) => (tx) =>
        tx`insert into users (tenant_id, email, full_name, role, branch_id, employee_no)
         values (${bank.id}, ${`${randomUUID()}@b.test`}, 'موظف', 'trainee', ${branch}, ${'7'.repeat(n)})`,
    ],
    [
      'email',
      len7(6, 254),
      6,
      254,
      (n) => (tx) =>
        tx`insert into users (tenant_id, email, full_name, role, branch_id)
         values (${bank.id}, ${`${'e'.repeat(n - 2)}@b`}, 'موظف', 'trainee', ${branch})`,
    ],
  ];
  for (const [field, values, min, max, run] of checks) {
    for (const n of values.filter((v) => v >= 0)) {
      const ok = await accepts(bank.id, run(n));
      assert.equal(ok, n >= min && n <= max, `${field} length ${n}`);
    }
  }
});

test('FR-03/06: decision table — role × branch for users inside a bank', async () => {
  const bank = await createBank(app, 1, 0);
  const branch = bank.branches[0] ?? '';
  const table: Array<[string, boolean, boolean]> = [
    // role, has branch, accepted
    ['platform_admin', false, false],
    ['platform_admin', true, false],
    ['bank_admin', false, true],
    ['bank_admin', true, true],
    ['manager', false, true],
    ['manager', true, true],
    ['trainee', false, false],
    ['trainee', true, true],
  ];
  for (const [role, hasBranch, expected] of table) {
    const ok = await accepts(
      bank.id,
      (tx) => tx`insert into users (tenant_id, email, full_name, role, branch_id)
        values (${bank.id}, ${`${randomUUID()}@b.test`}, 'موظف', ${role}, ${hasBranch ? branch : null})`,
    );
    assert.equal(ok, expected, `${role} branch=${hasBranch}`);
  }
});

test('FR-03: a user without a bank (tenant_id null) cannot be written through the app role', async () => {
  const bank = await createBank(app, 0, 0);
  await assert.rejects(
    withTenant(
      app,
      bank.id,
      (tx) => tx`insert into users (tenant_id, email, full_name, role)
         values (null, 'root@platform.test', 'مشرف', 'platform_admin')`,
    ),
    /row-level security/,
  );
});

test('FR-06: email is unique across banks, case-insensitively', async () => {
  const a = await createBank(app, 1, 0);
  const b = await createBank(app, 1, 0);
  await withTenant(
    app,
    a.id,
    (tx) =>
      tx`insert into users (tenant_id, email, full_name, role) values (${a.id}, 'Same@Bank.test', 'أحمد', 'bank_admin')`,
  );
  await assert.rejects(
    withTenant(
      app,
      b.id,
      (tx) =>
        tx`insert into users (tenant_id, email, full_name, role) values (${b.id}, 'same@bank.TEST', 'سارة', 'bank_admin')`,
    ),
    /duplicate key/,
  );
});
