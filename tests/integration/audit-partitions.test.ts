// T-26 / FR-22 (critical, from the T-04 review): audit_log is partitioned by UTC month. Retention
// BVA on the 12-month boundary (11 kept, 12 and 13 dropped), never below 12; only the owner can
// create, detach or drop partitions; rows of a future month land in their partition; creation is
// idempotent, also when job runs overlap; every partition keeps RLS forced and append-only rows.
// Test partitions live in 2020 and 2031, far from the months real rows are written to.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import postgres from 'postgres';
import { OpsError } from '../../apps/server/src/ops/backup-crypto.ts';
import { runRetention } from '../../apps/server/src/ops/retention.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
const { owner, db } = dbs;
before(async () => {
  await h.prepare(dbs);
  await h.reset(dbs);
});
beforeEach(() => h.clearAudit(dbs));
after(async () => {
  await dropTestPartitions();
  await h.reset(dbs);
  await db.end();
  await owner.end();
});

const ensure = (month: string) =>
  owner`select audit_partition_ensure(${month}::timestamptz) as made`;
const partitions = async (like = 'audit_log_%') =>
  (
    await owner`select c.relname from pg_inherits i join pg_class c on c.oid = i.inhrelid
               where i.inhparent = 'audit_log'::regclass and c.relname like ${like} order by 1`
  ).map((r) => String(r.relname));
const dropPlan = async (now: string, months: number) =>
  (await owner`select audit_partitions_drop(${now}::timestamptz, ${months}, true) as names`)[0]
    ?.names as string[];
async function dropTestPartitions() {
  for (const name of [
    ...(await partitions('audit_log_2020_%')),
    ...(await partitions('audit_log_2031_%')),
  ]) {
    await owner.unsafe(`alter table audit_log detach partition ${name}`);
    await owner.unsafe(`drop table ${name}`);
  }
}

test('FR-22: audit_log is range-partitioned with a default partition; RLS forced on parent and partitions', async () => {
  const [p] =
    await owner`select relkind, relforcerowsecurity as forced from pg_class where oid = 'audit_log'::regclass`;
  assert.deepEqual({ ...p }, { relkind: 'p', forced: true });
  const parts =
    await owner`select c.relname, c.relrowsecurity as on, c.relforcerowsecurity as forced
    from pg_inherits i join pg_class c on c.oid = i.inhrelid where i.inhparent = 'audit_log'::regclass`;
  assert.ok(parts.some((r) => r.relname === 'audit_log_default'));
  assert.ok(parts.length >= 5, 'default + current month + 3 ahead');
  for (const r of parts) assert.ok(r.on && r.forced, String(r.relname));
  const grants = await owner`select count(*)::int as n from information_schema.role_table_grants
    where grantee = 'beh_app' and table_name like 'audit_log%'`;
  assert.equal(grants[0]?.n, 0);
});

test('FR-22: retention BVA on the 12-month boundary — 11 kept, 12 dropped, 13 dropped (dry run)', async () => {
  for (const m of ['2020-01-10', '2020-02-10', '2020-03-10']) await ensure(m);
  const cases: Array<[string, string[]]> = [
    ['2021-01-31T23:59:59Z', []], // 2020-01 ends 11 months before 2021-01
    ['2021-02-01T00:00:00Z', ['audit_log_2020_01']], // exactly 12
    ['2021-03-15T12:00:00Z', ['audit_log_2020_01', 'audit_log_2020_02']], // 13 and 12; 2020-03 is 11
  ];
  for (const [now, expected] of cases) assert.deepEqual(await dropPlan(now, 12), expected, now);
  assert.deepEqual(
    await dropPlan('2021-03-15T12:00:00Z', 13),
    ['audit_log_2020_01'],
    'config raises it',
  );
  assert.deepEqual(await partitions('audit_log_2020_%'), [
    'audit_log_2020_01',
    'audit_log_2020_02',
    'audit_log_2020_03',
  ]);
});

test('FR-22: retention below 12 months is refused by the database and by the job (BVA 11)', async () => {
  await assert.rejects(owner`select audit_partitions_drop(now(), 11, true)`, /at least 12 months/);
  await assert.rejects(
    owner`select audit_partitions_drop(now(), null, true)`,
    /at least 12 months/,
  );
  await assert.rejects(
    runRetention(owner, { now: new Date(), dryRun: true, auditMonths: 11 }),
    (e) => e instanceof OpsError,
  );
});

test('FR-22: a real drop detaches and drops only the expired partitions; the default stays', async () => {
  for (const m of ['2020-01-10', '2020-02-10', '2020-03-10']) await ensure(m);
  const [r] = await owner`select audit_partitions_drop('2021-03-15T12:00:00Z', 12, false) as names`;
  assert.deepEqual(r?.names, ['audit_log_2020_01', 'audit_log_2020_02']);
  assert.deepEqual(await partitions('audit_log_2020_%'), ['audit_log_2020_03']);
  assert.ok((await partitions('audit_log_default')).length === 1);
  const [gone] = await owner`select to_regclass('audit_log_2020_01') as t`;
  assert.equal(gone?.t, null);
});

test('FR-22: the app role cannot create, detach, drop or read partitions directly', async () => {
  await ensure('2020-03-10');
  const denied = /permission denied|must be owner/;
  await assert.rejects(db`select audit_partition_ensure(now())`, denied);
  await assert.rejects(db`select audit_partitions_ensure(now(), 3, false)`, denied);
  await assert.rejects(db`select audit_partitions_drop(now(), 12, false)`, denied);
  await assert.rejects(db`alter table audit_log detach partition audit_log_2020_03`, denied);
  await assert.rejects(db`drop table audit_log_2020_03`, denied);
  await assert.rejects(db`drop table audit_log`, denied);
  await assert.rejects(db`select * from audit_log_2020_03`, denied);
  await assert.rejects(db`insert into audit_log_default (action) values ('x.y')`, denied);
  await assert.rejects(
    runRetention(db, { now: new Date(), dryRun: true }),
    (e) => e instanceof OpsError,
  );
  assert.deepEqual(await partitions('audit_log_2020_03'), ['audit_log_2020_03']);
});

test('FR-22: a row of a future month lands in its partition; past the created months in the default', async () => {
  await ensure('2031-06-10T00:00:00Z');
  await owner`insert into audit_log (action, at) values ('ops.retention', '2031-06-15T00:00:00Z'),
              ('ops.retention', '2031-06-30T23:59:59.999Z'), ('ops.retention', '2031-07-01T00:00:00Z')`;
  const rows = await h.unrestricted(
    dbs,
    ['audit_log'],
    (tx) => tx`select tableoid::regclass::text as part from audit_log order by at`,
  );
  assert.deepEqual(
    rows.map((r) => r.part),
    ['audit_log_2031_06', 'audit_log_2031_06', 'audit_log_default'],
  );
});

test('FR-22: a month whose rows were parked in the default is created and the rows moved into it', async () => {
  await owner`insert into audit_log (action, at) values ('ops.retention', '2031-07-01T00:00:00Z'),
              ('ops.retention', '2031-07-31T23:59:59.999Z'), ('ops.retention', '2031-08-01T00:00:00Z')`;
  const where = () =>
    h.unrestricted(
      dbs,
      ['audit_log'],
      (tx) => tx`select id, tableoid::regclass::text as part from audit_log order by at`,
    );
  const before = await where();
  assert.equal((await ensure('2031-07-10T00:00:00Z'))[0]?.made, true);
  const after = await where();
  assert.deepEqual(
    after.map((r) => [Number(r.id), r.part]),
    before.map((r, i) => [Number(r.id), i < 2 ? 'audit_log_2031_07' : 'audit_log_default']),
    'same ids, the July rows moved, the August row still parked',
  );
  const state = await owner`select c.relname, c.relforcerowsecurity as forced, t.tgenabled
    from pg_class c join pg_trigger t on t.tgrelid = c.oid and t.tgname = 'audit_log_no_change'
    where c.relname in ('audit_log_default', 'audit_log_2031_07') order by 1`;
  assert.deepEqual(
    state.map((r) => [r.relname, r.forced, r.tgenabled]),
    [
      ['audit_log_2031_07', true, 'O'],
      ['audit_log_default', true, 'O'],
    ],
    'RLS forced and the append-only trigger enabled again on both',
  );
  await assert.rejects(
    h.unrestricted(dbs, ['audit_log'], (tx) => tx`delete from audit_log`),
    /append-only/,
  );
});

test('FR-22: partitions follow UTC month boundaries whatever the session time zone', async () => {
  for (const tz of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
    const c = postgres(h.ownerUrl, {
      max: 1,
      onnotice: () => undefined,
      connection: { TimeZone: tz },
    });
    try {
      await c`select audit_partitions_ensure('2031-09-30T23:30:00Z', 0, false)`;
      await c`select audit_partition_ensure('2031-10-31T23:30:00Z')`;
      await c`insert into audit_log (action, at) values ('ops.retention', '2031-08-31T23:59:59.999Z'),
               ('ops.retention', '2031-09-01T00:00:00Z'), ('ops.retention', '2031-10-31T23:59:59.999Z'),
               ('ops.retention', '2031-11-01T00:00:00Z')`;
    } finally {
      await c.end();
    }
    const rows = await h.unrestricted(
      dbs,
      ['audit_log'],
      (tx) => tx`select tableoid::regclass::text as part from audit_log order by at`,
    );
    assert.deepEqual(
      rows.map((r) => r.part),
      ['audit_log_default', 'audit_log_2031_09', 'audit_log_2031_10', 'audit_log_default'],
      tz,
    );
    await h.clearAudit(dbs);
    await dropTestPartitions();
  }
});

test('FR-22: partition DDL behind a long transaction gives up after the lock timeout; the other steps still run', async () => {
  const held = await owner.reserve();
  await held`begin`;
  await held`select count(*) from audit_log`; // a long reader: ACCESS SHARE on every partition
  const t0 = performance.now();
  const lock = { timeoutMs: 150, attempts: 2, delayMs: 0 };
  const opts = { now: new Date('2031-01-15T00:00:00Z'), dryRun: false, auditMonths: 120, lock };
  let report: Awaited<ReturnType<typeof runRetention>>;
  try {
    const job = runRetention(owner, opts);
    // a sign-in style insert queued meanwhile is not stuck behind the job for long
    await owner`insert into audit_log (action) values ('ops.retention')`;
    report = await job;
  } finally {
    await held`rollback`;
    held.release();
  }
  assert.ok(performance.now() - t0 < 5000, 'bounded wait');
  assert.match(String(report.steps.partitionsCreate), /^failed: 55P03/);
  assert.ok(report.failed.includes('partitionsCreate'));
  for (const s of ['repeatWindows', 'otp', 'imports', 'banks', 'certificates', 'defaultRows'])
    assert.equal(report.steps[s], 'ok', s);
  const again = await runRetention(owner, opts);
  assert.deepEqual(again.failed, []);
  assert.equal(again.partitionsCreated, 4);
  await dropTestPartitions(); // the overlapping-runs test below creates these months itself
});

test('FR-22: partition creation is idempotent, also for 8 overlapping job runs', async () => {
  const now = '2031-01-15T00:00:00Z';
  const runs = await Promise.all(
    Array.from({ length: 8 }, async () => {
      const c = postgres(h.ownerUrl, { max: 1, onnotice: () => undefined });
      try {
        const [r] = await c`select audit_partitions_ensure(${now}::timestamptz, 3, false) as n`;
        return Number(r?.n);
      } finally {
        await c.end();
      }
    }),
  );
  assert.equal(
    runs.reduce((a, b) => a + b, 0),
    4,
    'each month created exactly once',
  );
  assert.deepEqual(
    (await partitions('audit_log_2031_0%')).filter((p) => p < 'audit_log_2031_05'),
    ['audit_log_2031_01', 'audit_log_2031_02', 'audit_log_2031_03', 'audit_log_2031_04'],
  );
  const [again] = await owner`select audit_partitions_ensure(${now}::timestamptz, 3, false) as n`;
  assert.equal(again?.n, 0);
  const [dry] = await owner`select audit_partitions_ensure(${now}::timestamptz, 4, true) as n`;
  assert.equal(dry?.n, 1, 'dry run counts the one missing month without creating it');
  await assert.rejects(owner`select audit_partitions_ensure(now(), 25, true)`, /out of range/);
  await assert.rejects(owner`select audit_partitions_ensure(now(), -1, true)`, /out of range/);
});

test('FR-22: rows stay append-only in every partition, even for the owner', async () => {
  await owner`insert into audit_log (action) values ('ops.retention')`;
  const [r] = await h.unrestricted(
    dbs,
    ['audit_log'],
    (tx) => tx`select tableoid::regclass::text as part from audit_log`,
  );
  const part = String(r?.part);
  await assert.rejects(
    h.unrestricted(dbs, ['audit_log', part], (tx) =>
      tx.unsafe(`update ${part} set action = 'x.y'`),
    ),
    /append-only/,
  );
  await assert.rejects(
    h.unrestricted(dbs, ['audit_log', part], (tx) => tx.unsafe(`delete from ${part}`)),
    /append-only/,
  );
  await assert.rejects(owner`truncate audit_log`, /append-only/);
});
