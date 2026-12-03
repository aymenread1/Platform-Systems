// T-26 / A-05, FR-23 (critical, from the T-24 review): the scheduled retention purge. BVA at every
// boundary (sign-in codes 24 h, import previews at expiry, bank contract + 12 months, certificates
// 5 years), dry run = same counts and no change, each run audited with counts only, a second run
// finds nothing, other banks untouched, and only the owner job session can purge.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import { type RetentionReport, runRetention } from '../../apps/server/src/ops/retention.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
const { db, owner } = dbs;
// The real clock: the job also manages audit partitions, and a far-future NOW would drop the
// partitions of the months the other tests write to.
const NOW = new Date(Math.floor(Date.now() / 1000) * 1000);
const ms = (d: number) => new Date(NOW.getTime() + d);
let ids: Record<h.UserKey, string>;

before(() => h.prepare(dbs));
beforeEach(async () => {
  await h.reset(dbs);
  await owner`truncate imports, certificates, final_attempts cascade`;
  ids = await h.seed(dbs);
});
after(async () => {
  await owner`truncate imports, certificates, final_attempts cascade`;
  await h.reset(dbs);
  await db.end();
  await owner.end();
});

const run = (dryRun = false) => runRetention(owner, { now: NOW, dryRun });
const count = (table: string) => h.countRows(dbs, table);

async function otpRows(): Promise<void> {
  const edge = 24 * h.HOUR;
  await h.unrestricted(dbs, ['otp_challenges', 'otp_verify_hits'], async (tx) => {
    for (const d of [-edge - 1, -edge, -edge + 1]) {
      await tx`insert into otp_challenges (email, code_hash, requested_ip, created_at, expires_at)
               values ('a@b.sa', ${randomBytes(32)}, '192.0.2.1', ${ms(d)}, ${ms(d + 10 * h.MIN)})`;
      await tx`insert into otp_verify_hits (ip, created_at) values ('192.0.2.1', ${ms(d)})`;
    }
  });
}

async function preview(expiresInMs: number): Promise<void> {
  await withTenant(owner, h.BANK_A, async (tx) => {
    const [i] =
      await tx`insert into imports (tenant_id, created_by, total, valid, invalid, seats_needed,
                          created_at, expires_at)
      values (${h.BANK_A}, ${ids.admin}, 1, 1, 0, 0, ${ms(-h.HOUR)}, ${ms(expiresInMs)}) returning id`;
    await tx`insert into import_rows (import_id, tenant_id, row_no, full_name, email, role)
             values (${i?.id}, ${h.BANK_A}, 2, 'اسم', 'p@bank-a.sa', 'trainee')`;
  });
}

/** A disabled bank with a trainee and a manager whose contract ended `shift` from NOW − 12 months. */
async function endedBank(shiftMs: number, active = false): Promise<string> {
  const id = randomUUID();
  await withTenant(owner, id, async (tx) => {
    await tx`insert into tenants (id, slug, name_ar, name_en, seat_limit, active, contract_ended_at)
             values (${id}, ${`ended-${id.slice(0, 8)}`}, 'بنك', 'Bank', 10, ${active},
                     ${NOW}::timestamptz - interval '12 months' + make_interval(secs => ${shiftMs / 1000}))`;
    const [b] =
      await tx`insert into branches (tenant_id, name) values (${id}, 'الفرع') returning id`;
    for (const [role, email] of [
      ['trainee', `t-${id}@x.sa`],
      ['manager', `m-${id}@x.sa`],
    ] as const) {
      await tx`insert into users (tenant_id, email, full_name, role, branch_id, employee_no, active)
               values (${id}, ${email}, 'موظف', ${role}, ${b?.id}, 'E-1', false)`;
    }
  });
  return id;
}

/** A certificate of a new trainee of bank A, issued `shift` from NOW − 5 years. */
async function certificate(shiftMs: number): Promise<string> {
  return withTenant(owner, h.BANK_A, async (tx) => {
    const [b] = await tx`select id from branches limit 1`;
    const [u] = await tx`insert into users (tenant_id, email, full_name, role, branch_id)
      values (${h.BANK_A}, ${`c-${randomUUID()}@bank-a.sa`}, 'حامل', 'trainee', ${b?.id}) returning id`;
    const [a] =
      await tx`insert into final_attempts (tenant_id, user_id, question_ids, question_versions, started_at, deadline_at,
                                                    submitted_at, score, level)
      values (${h.BANK_A}, ${u?.id}, ${[randomUUID()]}::uuid[], array[1], now() - interval '1 hour', now(), now(), 80, 'B1')
      returning id`;
    const [c] =
      await tx`insert into certificates (tenant_id, user_id, program, verify_token_hash, holder_name,
                                                  level, attempt_id, issued_at)
      values (${h.BANK_A}, ${u?.id}, 'banking-english', ${randomBytes(32)}, 'حامل', 'B1', ${a?.id},
              ${NOW}::timestamptz - interval '5 years' + make_interval(secs => ${shiftMs / 1000}))
      returning id`;
    return String(c?.id);
  });
}

const retentionAudit = () =>
  h.unrestricted(
    dbs,
    ['audit_log'],
    (tx) =>
      tx`select action, target, tenant_id, meta from audit_log where action like 'ops.%' order by id`,
  );

test('FR-23 (A-05): sign-in codes and verify hits — BVA at 24 h: older purged, exactly 24 h and newer kept', async () => {
  await otpRows();
  const r = await run();
  assert.equal(r.otp, 1);
  assert.equal(r.verifyHits, 1);
  assert.equal(await count('otp_challenges'), 2);
  assert.equal(await count('otp_verify_hits'), 2);
});

test('FR-23 (A-05): import previews — BVA at expiry: expired at NOW purged (rows too), NOW + 1 ms kept', async () => {
  await preview(0);
  await preview(1);
  const r = await run();
  assert.equal(r.imports, 1);
  const rows = await h.unrestricted(
    dbs,
    ['imports'],
    (tx) => tx`select status from imports order by expires_at`,
  );
  assert.deepEqual(
    rows.map((x) => x.status),
    ['expired', 'pending'],
  );
  assert.equal(await count('import_rows'), 1);
});

test('FR-23 (A-05): bank contract — BVA at 12 months: −1 ms and 0 erased, +1 ms kept; active banks kept', async () => {
  const older = await endedBank(-1);
  const exact = await endedBank(0);
  const recent = await endedBank(1);
  const active = await endedBank(-1, true);
  const r = await run();
  assert.deepEqual([r.banks, r.users], [2, 4]);
  const users = await h.unrestricted(
    dbs,
    ['users'],
    (tx) =>
      tx`select tenant_id, email, full_name, employee_no, active, purged_at from users
       where tenant_id in ${tx([older, exact, recent, active])}`,
  );
  for (const u of users) {
    const erased = u.tenant_id === older || u.tenant_id === exact;
    assert.equal(String(u.email).endsWith('@invalid'), erased, String(u.tenant_id));
    assert.equal(u.purged_at !== null, erased);
    if (erased) assert.ok(u.employee_no === null && !u.active && /محذوف/.test(String(u.full_name)));
  }
  const banks = await h.unrestricted(
    dbs,
    ['tenants'],
    (tx) => tx`select id from tenants where purged_at is not null order by id`,
  );
  assert.deepEqual(banks.map((b) => b.id).sort(), [older, exact].sort());
  const audit = (await retentionAudit()).filter((a) => a.action === 'ops.purge.bank');
  assert.deepEqual(audit.map((a) => a.meta).sort(), [{ users: 2 }, { users: 2 }]);
  assert.equal((await run()).banks, 0, 'a purged bank is not purged again');
});

test('FR-23: a bank purge erases only that bank — bank A users, acks and sessions are untouched', async () => {
  await endedBank(-1);
  await h.insertSession(dbs, { id: ids.trainee, bank: h.BANK_A }, NOW.getTime());
  const before = await h.unrestricted(
    dbs,
    ['users'],
    (tx) => tx`select email from users where tenant_id = ${h.BANK_A} order by email`,
  );
  await run();
  const after = await h.unrestricted(
    dbs,
    ['users'],
    (tx) => tx`select email from users where tenant_id = ${h.BANK_A} order by email`,
  );
  assert.deepEqual(after, before);
  assert.ok((await count('privacy_acks')) >= 1);
  assert.equal(await count('sessions'), 1);
});

test('FR-23 (A-05): certificates — BVA at 5 years: −1 ms and 0 purged, +1 ms kept', async () => {
  const older = await certificate(-1);
  const exact = await certificate(0);
  const recent = await certificate(1);
  const r = await run();
  assert.equal(r.certificates, 2);
  const left = await h.unrestricted(dbs, ['certificates'], (tx) => tx`select id from certificates`);
  assert.deepEqual(
    left.map((c) => c.id),
    [recent],
  );
  assert.ok(![older, exact].includes(String(left[0]?.id)));
});

test('FR-23 (A-05): dry run reports the same counts and changes nothing, writes no audit row', async () => {
  await otpRows();
  await preview(0);
  await endedBank(-1);
  await certificate(-1);
  const dry = await run(true);
  const totals = async () =>
    Promise.all(['otp_challenges', 'otp_verify_hits', 'certificates', 'import_rows'].map(count));
  const before = await totals();
  assert.equal((await retentionAudit()).length, 0);
  const real = await run();
  const strip = ({ dryRun: _d, partitionsCreated: _p, ...rest }: RetentionReport) => rest;
  assert.deepEqual(strip(dry), strip(real));
  assert.deepEqual(before, [3, 3, 1, 1]);
  assert.deepEqual(await totals(), [2, 2, 0, 0]);
});

test('FR-22: each real run writes one ops.retention row with counts only; a second run finds nothing', async () => {
  await otpRows();
  await certificate(-1);
  await run();
  const second = await run();
  for (const k of ['otp', 'verifyHits', 'imports', 'banks', 'users', 'certificates'] as const) {
    assert.equal(second[k], 0, k);
  }
  const rows = (await retentionAudit()).filter((a) => a.action === 'ops.retention');
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.tenant_id, null);
  assert.equal(rows[0]?.target, 'job:retention');
  assert.equal(rows[0]?.meta.otp, 1);
  assert.equal(rows[0]?.meta.certificates, 1);
  for (const v of Object.values(rows[0]?.meta ?? {})) assert.equal(typeof v, 'number');
});

test('FR-23: only the owner job session can purge — not the app role, not the owner without app.ops', async () => {
  const bank = await endedBank(-1);
  await assert.rejects(db`select ops_purge_bank(${bank}, ${NOW})`, /permission denied/);
  await assert.rejects(owner`select ops_purge_bank(${bank}, ${NOW})`, /owner job session required/);
  await assert.rejects(
    withTenant(db, bank, (tx) => tx`delete from certificates`),
    /permission denied/,
  );
  await assert.rejects(runRetention(db, { now: NOW, dryRun: false }), /migration owner/);
  const [t] = await h.unrestricted(
    dbs,
    ['tenants'],
    (tx) => tx`select purged_at from tenants where id = ${bank}`,
  );
  assert.equal(t?.purged_at, null);
});

test('FR-23: the job takes its clock from the database, and a dry run opens only READ ONLY transactions', async () => {
  const modes: string[] = [];
  const spy = new Proxy(owner, {
    get(target, prop, receiver) {
      if (prop !== 'begin') return Reflect.get(target, prop, receiver);
      return (mode: string, fn: Parameters<typeof owner.begin>[0]) => {
        modes.push(mode);
        return target.begin(mode, fn as never);
      };
    },
  });
  const [db0] = await owner`select now() as t`;
  const dry = await runRetention(spy, { dryRun: true });
  const drift = Math.abs(new Date(dry.now).getTime() - new Date(db0?.t).getTime());
  assert.ok(drift < 60_000, `now from the DB clock (drift ${drift} ms)`);
  assert.deepEqual(dry.failed, []);
  assert.ok(modes.length >= 8, 'every step ran in its own transaction');
  for (const m of modes) assert.match(m, /read only/);
  modes.length = 0;
  await runRetention(spy, { dryRun: false });
  assert.ok(modes.every((m) => /read write/.test(m)));
});
