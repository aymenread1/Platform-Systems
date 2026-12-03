// FIX-28 (D2-17; TEST-ONLY): the platform-admin audit list (`GET /platform/audit`, audit_list() of
// 005) at the NFR-02 volume: 2,000,000 audit rows for one bank plus 500,000 for four others, over
// the last 30 days (monthly partitions of 023, default partition for any month without one).
// audit_list() is SECURITY DEFINER: it runs its dynamic query as the owner with
// `app.audit_reader = on`, so the same query is explained the same way, with the values bound.
import { randomUUID } from 'node:crypto';
import type { TransactionSql } from 'postgres';
import type { Dbs } from '../integration/helpers.ts';

export const BIG = 2_000_000;
export const OTHERS = 500_000;
const RARE = 'tenant.disable';
const ACTIONS = ['quiz.submit', 'user.update', 'content.update', 'report.export', 'user.create'];

/** Seeds the rows in one statement; returns the banks and the id at the middle of the log. */
export async function seedAudit({ owner }: Dbs, bank: string) {
  const small = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const n = BIG + OTHERS;
  // Every 5th row belongs to one of the 4 other banks (500,000), the rest to `bank` (2,000,000);
  // 1 row in 20,000 is the rare action; the action is drawn from a hash of g, so it is independent
  // of the bank (every bank has every action). Ids grow with `at`, as in production.
  await owner`
    insert into audit_log (tenant_id, actor_id, action, target, ip, at, meta)
    select case when g % 5 = 0 then (${small}::uuid[])[(g / 5) % 4 + 1] else ${bank}::uuid end,
           ${randomUUID()}::uuid,
           case when (hashint4(g) & 2147483647) % 20000 = 0 then ${RARE}
                else (${ACTIONS}::text[])[(hashint4(g) & 2147483647) % 5 + 1] end,
           'user:' || g, ('10.0.0.0'::inet + (g % 250)),
           now() - interval '30 days' + (g::float8 / ${n}) * interval '30 days', '{}'::jsonb
    from generate_series(1, ${n}) g`;
  await owner`analyze audit_log`;
  const [mid] = await owner.begin(async (tx) => {
    await tx`select set_config('app.audit_reader', 'on', true)`;
    return tx`select id from audit_log order by id offset ${Math.floor(n / 2)} limit 1`;
  });
  if (!mid) throw new Error('audit seed: no rows visible to the reader');
  return { small: small[0] as string, middle: String(mid.id) };
}

/** The query of audit_list() as it builds it for the given filters, with its bound values. */
function auditQuery(before: string, tenant: string | null, action: string | null) {
  const values: Array<string | number> = [before];
  let where = 'a.id < $1::bigint';
  if (tenant !== null) where += ` and a.tenant_id = $${values.push(tenant)}::uuid`;
  if (action !== null) where += ` and a.action = $${values.push(action)}::text`;
  const sql =
    'select a.id, a.tenant_id, a.actor_id, a.action, a.target, a.ip, a.at, a.meta' +
    ` from audit_log a where ${where} order by a.id desc limit $${values.push(50)}::int`;
  return { sql, values };
}

type Explain = (title: string, run: (tx: TransactionSql) => Promise<unknown>) => Promise<void>;

/** Every filter combination of the audit view (none, bank, action, both), first and deep page. */
export async function explainAudit(
  explain: Explain,
  bank: string,
  seeded: { small: string; middle: string },
) {
  const max = '9223372036854775807';
  const cases: Array<[string, string, string | null, string | null]> = [
    ['no filter, page 1', max, null, null],
    ['no filter, deep page (before = middle id)', seeded.middle, null, null],
    ['bank with 2,000,000 rows, page 1', max, bank, null],
    ['bank with 2,000,000 rows, deep page', seeded.middle, bank, null],
    ['bank with 125,000 rows, page 1', max, seeded.small, null],
    ['common action (quiz.submit), page 1', max, null, 'quiz.submit'],
    [`rare action (${RARE}), page 1`, max, null, RARE],
    [`big bank + rare action (${RARE}), page 1`, max, bank, RARE],
    [`small bank + rare action (${RARE}), page 1`, max, seeded.small, RARE],
    ['small bank + common action, deep page', seeded.middle, seeded.small, 'quiz.submit'],
  ];
  for (const [title, before, tenant, action] of cases) {
    await explain(`platform audit list (limit 50): ${title}`, async (tx) => {
      await tx`select set_config('app.audit_reader', 'on', true)`;
      const q = auditQuery(before, tenant, action);
      return tx.unsafe(`explain (analyze, buffers, format text) ${q.sql}`, q.values);
    });
  }
}
