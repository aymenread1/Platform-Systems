// T-17 / T-18 (FR-15, FR-03): the database side of the reports. report_results and final_attempts
// carry a bank like every tenant table (policy pinned, RLS forced); the app role may only read
// them; the triggers keep the latest attempt per (user, item) whatever the insert order (ties by
// id); report_rows given another bank's branch ids returns nothing (RLS), and a final attempt is
// either open (no score, no level) or submitted with both.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as h from './helpers.ts';
import * as r from './reports-helpers.ts';

const dbs = h.openDbs();
let c: r.Content;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  c = await r.content(dbs);
});
beforeEach(() => h.reset(dbs));
after(async () => {
  await h.reset(dbs);
  await dbs.db.end();
  await dbs.owner.end();
});

test('FR-03/FR-15: report_results and final_attempts — tenant policy pinned, RLS forced, read-only for the app', async () => {
  for (const table of ['report_results', 'final_attempts']) {
    const [pol] = await dbs.owner`
      select cmd, permissive, qual, with_check from pg_policies
      where schemaname = 'public' and tablename = ${table} and policyname = 'tenant_isolation'`;
    assert.deepEqual(pol, {
      cmd: 'ALL',
      permissive: 'PERMISSIVE',
      qual: '(tenant_id = current_tenant_id())',
      with_check: '(tenant_id = current_tenant_id())',
    });
    const [rls] = await dbs.owner`select relrowsecurity, relforcerowsecurity from pg_class
                                  where relname = ${table}`;
    assert.deepEqual(rls, { relrowsecurity: true, relforcerowsecurity: true });
    const [priv] = await dbs.owner`
      select has_table_privilege('beh_app', ${table}, 'select') as s,
             has_table_privilege('beh_app', ${table}, 'insert') as i,
             has_table_privilege('beh_app', ${table}, 'update') as u,
             has_table_privilege('beh_app', ${table}, 'delete') as d`;
    assert.deepEqual(priv, { s: true, i: false, u: false, d: false }, table);
  }
  const [fn] = await dbs.owner`
    select has_function_privilege('beh_app',
      'report_results_keep(uuid, uuid, uuid, text, numeric, uuid, timestamptz)', 'execute') as x`;
  assert.equal(fn?.x, false, 'the app cannot write a result except by storing an attempt');
});

test('FR-15/A-08: the trigger keeps the latest attempt per (user, unit) and (user, scenario)', async () => {
  const w = await r.world(dbs, 1);
  const t = await r.trainee(dbs, w, w.branches[0] as string);
  const [u, s] = [c.units[0] as string, c.scenarios[0] as string];
  const at = (d: number) => new Date(Date.UTC(2026, 5, d));
  // Stored out of order: 2nd, 3rd, 1st; the 3rd (latest) stays.
  await r.quiz(dbs, w.bank, t, u, 1, 3, at(2));
  await r.quiz(dbs, w.bank, t, u, 3, 3, at(3));
  await r.quiz(dbs, w.bank, t, u, 0, 3, at(1));
  await r.sim(dbs, w.bank, t, s, 30, at(5));
  await r.sim(dbs, w.bank, t, s, 80, at(4));
  // Two attempts at the same instant: the larger id wins, the same rule as the backfill.
  const tie = [
    await r.quiz(dbs, w.bank, t, c.units[1] as string, 1, 3, at(6)),
    await r.quiz(dbs, w.bank, t, c.units[1] as string, 2, 3, at(6)),
  ];
  const rows = await withTenant(
    dbs.db,
    w.bank,
    (tx) => tx`
    select item_id, kind, round(pct, 2)::float8 as pct, attempt_id from report_results
    order by kind, attempt_at`,
  );
  assert.deepEqual(
    rows.map((x) => [x.kind, x.pct]).sort(),
    [
      ['quiz', 100],
      ['quiz', String(tie[0]) > String(tie[1]) ? 33.33 : 66.67],
      ['scenario', 30],
    ].sort(),
  );
});

test("FR-03: report_rows with another bank's branch ids sees nothing; the app cannot write results", async () => {
  const a = await r.world(dbs, 1);
  const b = await r.world(dbs, 1);
  const t = await r.trainee(dbs, b, b.branches[0] as string);
  await r.complete(dbs, b.bank, t, c.units[0] as string);
  const rows = await withTenant(
    dbs.db,
    a.bank,
    (tx) => tx`select * from report_rows(${b.branches}::uuid[], null, null)`,
  );
  assert.equal(rows.length, 0);
  const own = await withTenant(
    dbs.db,
    b.bank,
    (tx) => tx`select * from report_rows(${b.branches}::uuid[], null, null)`,
  );
  assert.equal(own.length, 1);
  await assert.rejects(
    withTenant(
      dbs.db,
      b.bank,
      (tx) => tx`
      insert into report_results (tenant_id, user_id, item_id, kind, pct, attempt_id, attempt_at)
      values (${b.bank}, ${t}, ${c.units[1] as string}, 'quiz', 100, gen_random_uuid(), now())`,
    ),
    /permission denied/,
  );
});

test('FR-18/A-09: a final attempt is open (no score, no level) or submitted with both', async () => {
  const w = await r.world(dbs, 1);
  const t = await r.trainee(dbs, w, w.branches[0] as string);
  await r.final(dbs, w.bank, t, null);
  await r.final(dbs, w.bank, t, 'B2');
  for (const [submitted, score, level] of [
    [true, null, 'B1'],
    [true, 70, null],
    [false, 70, 'B1'],
  ] as const) {
    await assert.rejects(
      withTenant(
        dbs.owner,
        w.bank,
        (tx) => tx`
        insert into final_attempts (tenant_id, user_id, question_ids, question_versions,
                                    deadline_at, submitted_at, score, level)
        values (${w.bank}, ${t}, ${[t]}::uuid[], '{1}', now() + interval '40 minutes',
                ${submitted ? new Date() : null}, ${score}, ${level})`,
      ),
      /check constraint/,
    );
  }
});
