// T-27 (quality gate evidence; TEST-ONLY): EXPLAIN (ANALYZE, BUFFERS) of the heaviest queries on
// the NFR-02 data set (one bank: 10,000 users, 500,000 attempts; tests/integration's perf seed) in
// the *_test database, as the app role inside the bank's transaction, as the app runs them.
//   node --env-file=.env tests/load/explain.ts <out.txt>
// report_rows* are plpgsql, so EXPLAIN shows them as one Function Scan; their bodies (from
// pg_proc) are explained too, with the parameters bound and the function's own settings.
// FIX-28: plus the platform-admin audit list at 2,500,000 audit rows (explain-audit.ts).
import { writeFileSync } from 'node:fs';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as a from '../integration/admin-helpers.ts';
import * as h from '../integration/helpers.ts';
import { restoreBranchStats, seedPerf } from '../integration/reports-perf-seed.ts';
import { explainAudit, seedAudit } from './explain-audit.ts';

const out = process.argv[2] ?? 'explain.txt';
const dbs = h.openDbs();
const lines: string[] = [];
type Tx = Parameters<Parameters<typeof withTenant>[2]>[0];

function record(title: string, plan: Array<Record<string, string>>) {
  const text = plan.map((r) => r['QUERY PLAN']).join('\n');
  const exec = /Execution Time: ([\d.]+) ms/.exec(text)?.[1];
  lines.push(`## ${title}\nExecution Time: ${exec} ms\n${text}\n`);
  console.log(title, exec, 'ms');
}

async function explain(title: string, bank: string, run: (tx: Tx) => Promise<unknown>) {
  record(title, (await withTenant(dbs.db, bank, run)) as Array<Record<string, string>>);
}

/** As the owner, the way the SECURITY DEFINER audit_list() runs its query. */
async function explainOwner(title: string, run: (tx: Tx) => Promise<unknown>) {
  record(title, (await dbs.owner.begin(run)) as Array<Record<string, string>>);
}

/** The body of a `return query` plpgsql function, its parameters as $1..$3. */
async function body(name: string): Promise<string> {
  const [row] = await dbs.owner`select prosrc from pg_proc where proname = ${name}`;
  const src = String(row?.prosrc);
  const q = src.slice(src.indexOf('return query') + 'return query'.length, src.lastIndexOf(';'));
  return q
    .replaceAll('p_branches', '$1::uuid[]')
    .replaceAll('p_from', '$2::timestamptz')
    .replaceAll('p_to', '$3::timestamptz');
}

await h.prepare(dbs);
await h.ensureContent(dbs);
await h.reset(dbs);
const t0 = performance.now();
const bank = await seedPerf(dbs);
console.log('perf seed', Math.round(performance.now() - t0), 'ms');
const token = await a.sessionFor(dbs, bank.admin, bank.id);
const all = (await withTenant(dbs.db, bank.id, (tx) => tx`select id from branches`)).map(
  (r) => r.id as string,
);
const one = all.slice(0, 1);
const E = 'explain (analyze, buffers, format text) ';
const bankBody = await body('report_rows_bank');
const scopedBody = await body('report_rows_scoped');
const t1 = performance.now();
const audit = await seedAudit(dbs, bank.id);
console.log('audit seed', Math.round(performance.now() - t1), 'ms');

// Two passes: the first warms the cache; the file keeps the second.
for (const pass of ['warm-up', 'measured']) {
  lines.length = 0;
  lines.push(`# EXPLAIN ANALYZE — ${pass} pass, ${new Date().toISOString()}\n`);
  await explain('summary: report_rows, whole bank (50 branches)', bank.id, (tx) =>
    tx.unsafe(
      `${E}select count(*), avg(completion), avg(average) from report_rows($1::uuid[], null, null)`,
      [all],
    ),
  );
  await explain('summary: report_rows, 1 branch (scoped path)', bank.id, (tx) =>
    tx.unsafe(
      `${E}select count(*), avg(completion), avg(average) from report_rows($1::uuid[], null, null)`,
      [one],
    ),
  );
  await explain(
    'report_rows_bank body (enable_seqscan=off as in the function), whole bank',
    bank.id,
    async (tx) => {
      await tx`set local enable_seqscan = off`;
      return tx.unsafe(E + bankBody, [all, null, null]);
    },
  );
  await explain('report_rows_scoped body, 1 branch, period 2026-03..2026-09', bank.id, (tx) =>
    tx.unsafe(E + scopedBody, [one, '2026-03-01', '2026-09-01']),
  );
  await explain(
    'trainee list: /reports/trainees sort=completion page 50 (whole bank)',
    bank.id,
    (tx) =>
      tx.unsafe(
        `${E}with r as (select * from report_rows($1::uuid[], null, null) r)
       select (select count(*) from r), (select jsonb_agg(x) from (select * from r
         order by completion asc nulls last, full_name, user_id limit 20 offset 980) x)`,
        [all],
      ),
  );
  await explain('trainee list with search q=%موظف 12% (whole bank)', bank.id, (tx) =>
    tx.unsafe(
      `${E}select * from report_rows($1::uuid[], null, null) r
       where r.full_name ilike $2 or r.email ilike $2 or r.employee_no ilike $2
       order by branch_name, full_name, user_id limit 20`,
      [all, '%موظف 12%'],
    ),
  );
  await explain('admin users list page 1 + count (FR-06)', bank.id, (tx) =>
    tx.unsafe(
      `${E}select u.id, u.full_name, b.name from users u left join branches b on b.id = u.branch_id
       where u.anonymized_at is null order by u.created_at desc, u.id limit 50 offset 0`,
    ),
  );
  await explain('admin users count (FR-06)', bank.id, (tx) =>
    tx.unsafe(`${E}select count(*) from users u where u.anonymized_at is null`),
  );
  await explain('session lookup: auth_session_touch (every authenticated request)', bank.id, (tx) =>
    tx.unsafe(`${E}select * from auth_session_touch($1, now())`, [h.sha256(token)]),
  );
  await explainAudit(explainOwner, bank.id, audit);
}
writeFileSync(out, lines.join('\n'));
await restoreBranchStats(dbs);
await h.reset(dbs);
await dbs.db.end();
await dbs.owner.end();
