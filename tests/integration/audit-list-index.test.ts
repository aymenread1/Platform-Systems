// FIX-28 (D2-17) / FR-22: the platform audit list filtered by bank AND action (audit_list() of 005:
// `id < before [and tenant_id = ?] [and action = ?] order by id desc limit ?`). Before 030 the
// planner had (tenant_id, id) and (action, id) only, so a combined filter read every row of the
// bank (or of the action) and sorted them: 180–265 ms at 2,500,000 rows. 030 adds
// (tenant_id, action, id): both filters and the keyset order come from one index on every
// partition, present and future. Test partitions live in 2031, far from real rows.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { list } from '../../apps/server/src/modules/audit/repo.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
const { owner } = dbs;
const T1 = randomUUID();
const T2 = randomUUID();
before(async () => {
  await h.prepare(dbs);
  await h.reset(dbs);
});
after(async () => {
  await h.reset(dbs);
  for (const r of await owner`select c.relname from pg_inherits i join pg_class c
      on c.oid = i.inhrelid where i.inhparent = 'audit_log'::regclass
      and c.relname like 'audit_log_2031_%'`) {
    await owner.unsafe(`alter table audit_log detach partition ${r.relname}`);
    await owner.unsafe(`drop table ${r.relname}`);
  }
  await dbs.db.end();
  await owner.end();
});

const INDEX_COLUMNS = 'tenant_id, action, id';

/** Partitions of audit_log whose indexes include none on (tenant_id, action, id). */
async function partitionsWithoutIndex(): Promise<string[]> {
  const rows = await owner`
    select c.relname from pg_inherits i join pg_class c on c.oid = i.inhrelid
    where i.inhparent = 'audit_log'::regclass and not exists (
      select 1 from pg_index x where x.indrelid = c.oid
        and (select string_agg(a.attname, ', ' order by k.n) from unnest(x.indkey) with ordinality
             k(attnum, n) join pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum)
            = ${INDEX_COLUMNS})`;
  return rows.map((r) => String(r.relname));
}

test('FR-22: audit_log has an index on (tenant_id, action, id) on the parent and every partition', async () => {
  const [parent] = await owner`
    select count(*)::int as n from pg_index x join pg_class i on i.oid = x.indexrelid
    where x.indrelid = 'audit_log'::regclass and i.relname = 'audit_log_tenant_action_id_idx'`;
  assert.equal(parent?.n, 1);
  assert.deepEqual(await partitionsWithoutIndex(), []);
});

test('FR-22: a partition created later (audit_partition_ensure) gets the index too', async () => {
  await owner`select audit_partition_ensure('2031-03-10T00:00:00Z'::timestamptz)`;
  assert.deepEqual(await partitionsWithoutIndex(), []);
});

test('FR-22: bank + action filter with keyset paging reads one index range, in id order, no sort', async () => {
  await owner`insert into audit_log (tenant_id, action, target)
    select case when g % 2 = 0 then ${T1}::uuid else ${T2}::uuid end,
           case when g % 3 = 0 then 'user.create' else 'quiz.submit' end, 'user:' || g
    from generate_series(1, 3000) g`;
  await owner`analyze audit_log`;
  const plan = await owner.begin(async (tx) => {
    await tx`select set_config('app.audit_reader', 'on', true)`;
    // Small table: rule the cheap whole-table plans out so the test sees the best index path.
    await tx`set local enable_seqscan = off`;
    await tx`set local enable_bitmapscan = off`;
    return tx.unsafe(
      `explain (format text) select a.id, a.tenant_id, a.actor_id, a.action, a.target, a.ip, a.at, a.meta
       from audit_log a
       where a.id < $1::bigint and a.tenant_id = $2::uuid and a.action = $3::text
       order by a.id desc limit 50`,
      ['9223372036854775807', T1, 'user.create'],
    );
  });
  const text = plan.map((r) => String(r['QUERY PLAN'])).join('\n');
  assert.match(text, /Index Scan Backward using audit_log_\w+_tenant_id_action_id_idx/, text);
  assert.match(
    text,
    /Index Cond: \(\(tenant_id = .*\) AND \(action = .*\) AND \(id < .*\)\)/,
    text,
  );
  // No Sort node (Merge Append's own "Sort Key" line only names the merge order).
  assert.doesNotMatch(text, /(^|->\s+)Sort\s+\(/m, text);
});

test('FR-22: audit_list() by bank + action pages newest first through every row; bank roles refused', async () => {
  const ids = await h.seed(dbs);
  const now = Date.now();
  const platform = h.sha256(await h.insertSession(dbs, { id: ids.platform, bank: null }, now));
  const expected = await owner.begin(async (tx) => {
    await tx`select set_config('app.audit_reader', 'on', true)`;
    return tx`select id::text as id from audit_log where tenant_id = ${T2} and action = 'user.create'
              order by id desc`;
  });
  assert.equal(expected.length, 500);
  const seen: string[] = [];
  let before: string | null = null;
  for (let page = 0; page < 6; page++) {
    const f = { before, limit: 100, tenant: T2, action: 'user.create' };
    const rows = await list(dbs.db, platform, new Date(now), f);
    seen.push(...rows.map((r) => r.id));
    if (rows.length < 100) break;
    before = rows.at(-1)?.id ?? null;
  }
  assert.deepEqual(
    seen,
    expected.map((r) => String(r.id)),
  );
  const admin = h.sha256(await h.insertSession(dbs, { id: ids.admin, bank: h.BANK_A }, now));
  await assert.rejects(
    list(dbs.db, admin, new Date(now), { before: null, limit: 50, tenant: T2, action: null }),
    /platform admin session required/,
  );
});
