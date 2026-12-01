// T-26 / FR-22 (critical, from the T-04 review): repeated sign-in failures do not flood the log.
// Decision table: window state (none / open / expired, with or without counted repeats) × outcome
// (same-reason failure / other-reason failure / success / job flush) → rows written. BVA on the
// 15-minute window end; concurrency: 20 simultaneous failures of one address; the window table
// keeps only a hash of the address and is closed to the app role.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { runRetention } from '../../apps/server/src/ops/retention.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
const { db, owner } = dbs;
const T0 = new Date('2026-12-01T08:00:00.000Z');
const at = (ms: number) => new Date(T0.getTime() + ms);
const UNKNOWN = 'nobody@unknown-bank.sa';
const RIGHT = Buffer.alloc(32, 1);
const WRONG = Buffer.alloc(32, 2);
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

let ipSeq = 0;
const verify = (email: string, now: Date, hash = WRONG, ip = `198.51.100.${(ipSeq++ % 250) + 1}`) =>
  db`select auth_verify_otp(${email}, ${hash}, ${now}, ${randomBytes(32)},
                            ${new Date(now.getTime() + h.HOUR)}, ${ip}) as role`;
const requestCode = (email: string, now: Date) =>
  db`select * from auth_request_otp(${email}, '203.0.113.1', ${RIGHT}, ${now})`;
interface LogRow {
  id: number;
  action: string;
  actor_id: string | null;
  meta: { reason?: string; repeats?: number; firstId?: number; firstIp?: string; ipCount?: number };
  host: string | null;
}
const log = async (): Promise<LogRow[]> =>
  (
    await h.unrestricted(
      dbs,
      ['audit_log'],
      (tx) => tx`select id, action, actor_id, meta, host(ip) as host from audit_log order by id`,
    )
  ).map((r) => ({
    id: Number(r.id),
    action: String(r.action),
    actor_id: r.actor_id,
    meta: r.meta,
    host: r.host,
  }));
const windows = () =>
  h.unrestricted(
    dbs,
    ['audit_login_bursts'],
    (tx) => tx`select * from audit_login_bursts order by reason`,
  );
const flush = (now: Date) => runRetention(owner, { now, dryRun: false });
const actions = async () =>
  (await log()).map((r) => `${r.action}${r.meta.reason ? `:${r.meta.reason}` : ''}`);

test('FR-22: none + failure → one failure row, window opened with 0 repeats', async () => {
  await verify(UNKNOWN, T0);
  assert.deepEqual(await actions(), ['auth.login.failure:no_code']);
  const [w, ...more] = await windows();
  assert.equal(more.length, 0);
  assert.equal(w?.repeats, 0);
  assert.equal(Number(w?.first_id), (await log())[0]?.id);
});

test('FR-22: window BVA — 15 min − 1 ms is counted, 15 min exactly opens a new window', async () => {
  await verify(UNKNOWN, T0);
  await verify(UNKNOWN, at(15 * h.MIN - 1));
  assert.deepEqual(await actions(), ['auth.login.failure:no_code']);
  assert.equal((await windows())[0]?.repeats, 1);
  await verify(UNKNOWN, at(30 * h.MIN - 1)); // window [T0, T0+15m) ended: count row, then new row
  const rows = await log();
  assert.deepEqual(await actions(), [
    'auth.login.failure:no_code',
    'auth.login.failure_repeat:no_code',
    'auth.login.failure:no_code',
  ]);
  assert.deepEqual(rows[1]?.meta, {
    reason: 'no_code',
    repeats: 1,
    firstId: rows[0]?.id,
    firstIp: rows[0]?.host,
    ipCount: 2,
  });
});

test('FR-22: expired window with 0 repeats + failure → no count row, just the new failure', async () => {
  await verify(UNKNOWN, T0);
  await verify(UNKNOWN, at(15 * h.MIN));
  assert.deepEqual(await actions(), ['auth.login.failure:no_code', 'auth.login.failure:no_code']);
  assert.equal((await windows()).length, 1);
});

test('FR-22: open window + another reason → its own row and window (wrong_code ×5 then locked)', async () => {
  await requestCode(h.USERS.trainee.email, T0);
  for (let i = 0; i < 7; i++) await verify(h.USERS.trainee.email, at(i * 1000));
  assert.deepEqual(await actions(), ['auth.login.failure:wrong_code', 'auth.login.failure:locked']);
  assert.deepEqual(
    (await windows()).map((w) => [w.reason, w.repeats]),
    [
      ['locked', 1],
      ['wrong_code', 4],
    ],
  );
  for (const r of await log()) assert.equal(r.actor_id, ids.trainee);
});

test('FR-22: open window with repeats + success → count row, then the success; windows closed', async () => {
  await requestCode(h.USERS.trainee.email, T0);
  await verify(h.USERS.trainee.email, at(1000));
  await verify(h.USERS.trainee.email, at(2000), WRONG, '192.0.2.77');
  assert.equal((await verify(h.USERS.trainee.email, at(3000), RIGHT))[0]?.role, 'trainee');
  const rows = await log();
  assert.deepEqual(await actions(), [
    'auth.login.failure:wrong_code',
    'auth.login.failure_repeat:wrong_code',
    'auth.login.success',
  ]);
  assert.deepEqual(rows[1]?.meta, {
    reason: 'wrong_code',
    repeats: 1,
    firstId: rows[0]?.id,
    firstIp: rows[0]?.host,
    ipCount: 2,
  });
  assert.equal(rows[1]?.host, '192.0.2.77', 'the count row carries the last address');
  assert.equal((await windows()).length, 0);
});

test('FR-22: open window with 0 repeats + success → the success only; none + success → the success', async () => {
  await requestCode(h.USERS.trainee.email, T0);
  await verify(h.USERS.trainee.email, at(1000));
  await verify(h.USERS.trainee.email, at(2000), RIGHT);
  await requestCode(h.USERS.manager.email, T0);
  await verify(h.USERS.manager.email, at(3000), RIGHT);
  assert.deepEqual(await actions(), [
    'auth.login.failure:wrong_code',
    'auth.login.success',
    'auth.login.success',
  ]);
  assert.equal((await windows()).length, 0);
});

test('FR-22: job flush — expired with repeats → count row; expired without → removed; open → kept', async () => {
  const [x, y, z] = ['x.one@unknown.sa', 'y.two@unknown.sa', 'z.three@unknown.sa'];
  for (const t of [0, 1000, 2000]) await verify(x, at(t));
  await verify(y, at(0));
  await verify(z, at(10 * h.MIN));
  await verify(z, at(11 * h.MIN));
  const report = await flush(at(15 * h.MIN));
  assert.equal(report.repeatWindows, 1);
  const rows = await log();
  const counted = rows.filter((r) => r.action === 'auth.login.failure_repeat');
  assert.deepEqual(
    counted.map((r) => r.meta.repeats),
    [2],
  );
  assert.deepEqual(
    (await windows()).map((w) => w.repeats),
    [1],
    'z (still open) is kept',
  );
  const dry = await runRetention(owner, { now: at(26 * h.MIN), dryRun: true });
  assert.equal(dry.repeatWindows, 1);
  assert.equal((await windows()).length, 1, 'a dry run closes nothing');
});

test('FR-22: addresses are counted apart, case-insensitively, and only a hash is kept', async () => {
  await verify(UNKNOWN, T0);
  await verify(UNKNOWN.toUpperCase(), at(1000));
  await verify('other@unknown-bank.sa', at(2000));
  assert.equal((await log()).length, 2);
  const ws = await windows();
  const hash = createHash('sha256').update(UNKNOWN).digest();
  assert.ok(ws.some((w) => Buffer.from(w.email_hash).equals(hash) && w.repeats === 1));
  assert.ok(!JSON.stringify(ws).includes('unknown-bank'));
});

test('FR-22: concurrency — 20 simultaneous failures of one address: 1 row + 19 counted', async () => {
  await Promise.all(Array.from({ length: 20 }, (_, i) => verify(UNKNOWN, at(i))));
  assert.deepEqual(await actions(), ['auth.login.failure:no_code']);
  await flush(at(h.HOUR));
  const rows = await log();
  assert.deepEqual(
    rows.filter((r) => r.action === 'auth.login.failure_repeat').map((r) => r.meta.repeats),
    [19],
  );
});

test('FR-22: concurrency — 20 simultaneous wrong codes: rows + counted repeats = 20, two reasons', async () => {
  await requestCode(h.USERS.trainee.email, T0);
  await Promise.all(Array.from({ length: 20 }, (_, i) => verify(h.USERS.trainee.email, at(i))));
  await flush(at(h.HOUR));
  const rows = (await log()).filter((r) => r.action !== 'ops.retention');
  const failures = rows.filter((r) => r.action === 'auth.login.failure');
  const counted = rows.filter((r) => r.action === 'auth.login.failure_repeat');
  assert.deepEqual(failures.map((r) => r.meta.reason).sort(), ['locked', 'wrong_code']);
  assert.equal(failures.length + counted.reduce((n, r) => n + Number(r.meta.repeats), 0), 20);
});

test('FR-22: the app role cannot touch the window table or call the logging functions', async () => {
  const denied = /permission denied/;
  await assert.rejects(db`select * from audit_login_bursts`, denied);
  await assert.rejects(db`delete from audit_login_bursts`, denied);
  await assert.rejects(db`select audit_login_flush(null, null, null)`, denied);
  await assert.rejects(
    db`select audit_login(null, null, 'a@b.sa', null, 'no_code', now())`,
    denied,
  );
  await assert.rejects(
    db`select audit_bank(${randomBytes(32)}, now(), 'ops.retention', null, null, '{}')`,
    /reserved/,
  );
});

test('FR-22: the count row keeps the first address and the number of distinct addresses (BVA 1, 2, 32, 33)', async () => {
  const cases: Array<[string, string[], number]> = [
    ['one.ip@unknown.sa', ['192.0.2.1', '192.0.2.1', '192.0.2.1'], 1],
    ['two.ip@unknown.sa', ['192.0.2.1', '192.0.2.2', '192.0.2.1', '192.0.2.2'], 2],
    ['v6.ip@unknown.sa', ['2001:db8::1', '2001:db8::1', '2001:db8::2'], 2],
    ['many.ip@unknown.sa', Array.from({ length: 33 }, (_, i) => `192.0.2.${i + 1}`), 32],
    ['more.ip@unknown.sa', Array.from({ length: 40 }, (_, i) => `192.0.2.${i + 1}`), 32],
  ];
  for (const [email, ips] of cases) {
    for (const [i, ip] of ips.entries()) await verify(email, at(i * 1000), WRONG, ip);
  }
  await flush(at(h.HOUR));
  const counted = (await log()).filter((r) => r.action === 'auth.login.failure_repeat');
  assert.deepEqual(
    counted.map((r) => [r.meta.firstIp, r.meta.ipCount, r.host]),
    cases.map(([, ips, n]) => [ips[0], n, ips.at(-1)]),
    'first address, distinct count (capped at 32), last address on the row itself',
  );
});

test('FR-22: concurrency — the same address in different letter cases never races into a duplicate window', async () => {
  for (let i = 0; i < 25; i++) {
    const email = `race.${i}@unknown-bank.sa`;
    const results = await Promise.allSettled([
      verify(email, at(i)),
      verify(email.toUpperCase(), at(i)),
      verify(`Race.${i}@Unknown-Bank.sa`, at(i)),
    ]);
    for (const r of results)
      assert.equal(r.status, 'fulfilled', String((r as PromiseRejectedResult).reason));
  }
  const ws = await windows();
  assert.equal(ws.length, 25);
  assert.ok(ws.every((w) => w.repeats === 2));
});
