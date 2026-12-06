// FIX-05 / gate D-35 (FR-03, defence in depth): every SECURITY DEFINER function runs with a pinned
// search_path and is not executable by PUBLIC; the three trigger functions that lacked the revoke
// (certificates_serial, report_results_quiz, report_results_scenario; 027) cannot be called by the
// app role, while the triggers they back still fire on the app role's inserts.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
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

const TRIGGERS = ['certificates_serial', 'report_results_quiz', 'report_results_scenario'];

test('FR-03: no SECURITY DEFINER function is executable by PUBLIC, and each pins search_path', async () => {
  const rows = await dbs.owner`
    select p.oid::regprocedure::text as fn,
           exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                   where a.grantee = 0 and a.privilege_type = 'EXECUTE') as public_exec,
           exists (select 1 from unnest(p.proconfig) s where s like 'search_path=%') as pinned
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prosecdef
    order by 1`;
  assert.ok(rows.length >= 20, `found ${rows.length} definer functions`);
  assert.deepEqual(
    rows.filter((x) => x.public_exec).map((x) => x.fn),
    [],
  );
  assert.deepEqual(
    rows.filter((x) => !x.pinned).map((x) => x.fn),
    [],
  );
});

for (const fn of TRIGGERS) {
  test(`FR-03: the app role cannot execute trigger function ${fn}() directly`, async () => {
    const [p] = await dbs.owner`
      select has_function_privilege('beh_app', ${`${fn}()`}, 'execute') as app,
             (select prosecdef from pg_proc where proname = ${fn}) as definer`;
    assert.deepEqual(p, { app: false, definer: true });
    await assert.rejects(dbs.db.unsafe(`select ${fn}()`), /permission denied for function/);
  });
}

test('FR-15/FR-19: the revoked trigger functions still fire on the app role inserts', async () => {
  const w = await r.world(dbs, 1);
  const t = await r.trainee(dbs, w, w.branches[0] as string);
  const attempt = randomUUID();
  await withTenant(dbs.owner, w.bank, async (tx) => {
    await tx`insert into final_attempts (id, tenant_id, user_id, question_ids, question_versions,
                                         started_at, deadline_at, submitted_at, score, level)
             values (${attempt}, ${w.bank}, ${t}, ${[randomUUID()]}::uuid[], '{1}', now(),
                     now() + interval '40 minutes', now(), 80, 'B2')`;
  });
  const serial = await withTenant(dbs.db, w.bank, async (tx) => {
    await tx`insert into quiz_attempts (tenant_id, user_id, unit_id, unit_version, answers, correct,
                                        total, idem_key)
             values (${w.bank}, ${t}, ${c.units[0] as string}, 1, '[{"q":1}]', 3, 4, ${randomUUID()})`;
    await tx`insert into scenario_attempts (tenant_id, user_id, scenario_id, scenario_version, picks,
                                            points, max_points, score, idem_key)
             values (${w.bank}, ${t}, ${c.scenarios[0] as string}, 1, '[{"s":1}]', 20, 40, 50,
                     ${randomUUID()})`;
    const [cert] = await tx`
      insert into certificates (tenant_id, user_id, program, verify_token_hash, holder_name, level,
                                attempt_id)
      values (${w.bank}, ${t}, 'banking-english', ${randomBytes(32)}, 'متدرب', 'B2', ${attempt})
      returning serial`;
    return String(cert?.serial);
  });
  assert.match(serial, /^IC-BE-\d{4}-\d{6}$/);
  const kept = await withTenant(
    dbs.owner,
    w.bank,
    (tx) => tx`select kind, pct::float as pct from report_results order by kind`,
  );
  assert.deepEqual(
    kept.map((k) => [k.kind, k.pct]),
    [
      ['quiz', 75],
      ['scenario', 50],
    ],
  );
});
