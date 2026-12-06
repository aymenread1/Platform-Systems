// T-04/T-05 review fixes (005_audit_hardening, critical):
// 1. beh_app has no privilege on audit_log; bank rows go through audit_bank(), which takes actor
//    and bank from the session and refuses the auth.* / privacy.* actions of the definer functions.
// 2. Only the current notice version can be acknowledged, and the gate checks that exact version.
// 3. Every session-trusting function applies the session rules: expiry, 30-minute idle (30:00
//    passes, 30:01 fails), active user and bank. Worst case: 4 functions × 6 session states.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { PRIVACY_VERSION } from '@beh/shared';
import type { TransactionSql } from 'postgres';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as h from './helpers.ts';

const { USERS, BANK_A, BANK_B, MIN, HOUR } = h;
const dbs = h.openDbs();
const { db, owner } = dbs;
const now = new Date(Date.parse('2026-12-01T08:00:00.000Z'));
let ids: Record<h.UserKey, string>;

before(() => h.prepare(dbs));
beforeEach(async () => {
  await h.reset(dbs);
  ids = await h.seed(dbs, { acked: false });
});
after(async () => {
  await h.reset(dbs);
  await db.end();
  await owner.end();
});

const session = (key: h.UserKey, age = 0, idle = 0) =>
  h.insertSession(dbs, { id: ids[key], bank: USERS[key].bank }, now.getTime(), age, idle);
const rows = () =>
  h.unrestricted(dbs, ['audit_log'], (tx) => tx`select * from audit_log order by id`);
const acks = () => h.unrestricted(dbs, ['privacy_acks'], (tx) => tx`select * from privacy_acks`);
const bankAudit = (
  sql: typeof db | TransactionSql,
  token: string | Buffer,
  action = 'user.create',
) =>
  sql`select audit_bank(${typeof token === 'string' ? h.sha256(token) : token}, ${now}, ${action},
                        'user:x', '10.0.0.1', '{}'::jsonb)`;

for (const scope of [BANK_A, BANK_B] as const) {
  test(`FR-22: a direct insert is denied, even in a transaction set to ${scope === BANK_A ? 'its' : 'another'} bank`, async () => {
    await assert.rejects(
      withTenant(db, scope, async (tx) => {
        await tx`select set_config('app.tenant_id', ${scope}, true)`;
        return tx`insert into audit_log (tenant_id, actor_id, action, ip)
                  values (${scope}, ${ids.adminB}, 'auth.login.success', '10.9.9.9')`;
      }),
      /permission denied/,
    );
    assert.equal((await rows()).length, 0);
  });
}

test('FR-22: audit_bank takes actor and bank from the session — forged settings change nothing', async () => {
  const token = await session('admin');
  await withTenant(db, BANK_B, async (tx) => {
    await tx`select set_config('app.session_user', ${ids.adminB}, true)`;
    await bankAudit(tx, token);
  });
  const [r, ...rest] = await rows();
  assert.equal(rest.length, 0);
  assert.equal(r?.actor_id, ids.admin);
  assert.equal(r?.tenant_id, BANK_A);
});

test('FR-22: audit_bank has no actor or bank parameter', async () => {
  const [f] = await owner`select pg_get_function_identity_arguments('audit_bank'::regproc) as args`;
  assert.doesNotMatch(String(f?.args), /actor|tenant/);
});

for (const action of ['auth.login.success', 'auth.login.failure', 'auth.logout', 'privacy.ack']) {
  test(`FR-22: audit_bank and audit_platform refuse the reserved action ${action}`, async () => {
    await assert.rejects(bankAudit(db, await session('admin'), action), /reserved audit action/);
    await assert.rejects(
      db`select audit_platform(${h.sha256(await session('platform'))}, ${now}, ${action}, null, null, '{}'::jsonb)`,
      /reserved audit action/,
    );
    assert.equal((await rows()).length, 0);
  });
}

test('FR-22: audit_bank refuses a platform admin session (no bank)', async () => {
  await assert.rejects(bankAudit(db, await session('platform')), /bank session required/);
});

// --- 2. notice version -------------------------------------------------------------------
test('FR-23: the database knows the same current notice version as the app', async () => {
  const [r] = await owner`select privacy_current_version() as v`;
  assert.equal(r?.v, PRIVACY_VERSION);
});

for (const version of [0, 2, 3, 32767]) {
  test(`FR-23: privacy_ack refuses version ${version} at the database level`, async () => {
    const token = await session('trainee');
    await assert.rejects(
      db`select privacy_ack(${h.sha256(token)}, ${version}::smallint, '10.0.0.1', ${now})`,
      /current notice version/,
    );
    assert.equal((await acks()).length, 0);
  });
}

test('FR-23: a stored acknowledgement of a later version does not open the gate', async () => {
  await h.unrestricted(
    dbs,
    ['privacy_acks'],
    (tx) =>
      tx`insert into privacy_acks (user_id, tenant_id, version) values (${ids.trainee}, ${BANK_A}, 32767)`,
  );
  const [r] =
    await db`select privacy_version from auth_session_touch(${h.sha256(await session('trainee'))}, ${now})`;
  assert.equal(r?.privacy_version, null);
});

// --- 3. session rules in every session-trusting function -----------------------------------
type State = 'valid' | 'idle 30:00' | 'idle 30:01' | 'expired' | 'user disabled' | 'bank disabled';
const STATES: State[] = [
  'valid',
  'idle 30:00',
  'idle 30:01',
  'expired',
  'user disabled',
  'bank disabled',
];

async function sessionIn(state: State, key: 'admin' | 'platform'): Promise<string> {
  if (state === 'idle 30:00') return session(key, 30 * MIN, 30 * MIN);
  if (state === 'idle 30:01') return session(key, 31 * MIN, 30 * MIN + 1000);
  if (state === 'expired') return session(key, 12 * HOUR + 1000, 0);
  if (state === 'user disabled') {
    await h.unrestricted(
      dbs,
      ['users'],
      (tx) => tx`update users set active = false where id = ${ids[key]}`,
    );
  }
  if (state === 'bank disabled') {
    await h.unrestricted(
      dbs,
      ['tenants'],
      (tx) => tx`update tenants set active = false where id = ${BANK_A}`,
    );
  }
  return session(key);
}

const FUNCS: Array<[string, 'admin' | 'platform', (sid: Buffer) => Promise<unknown>]> = [
  ['audit_bank', 'admin', (sid) => bankAudit(db, sid)],
  [
    'audit_platform',
    'platform',
    (sid) => db`select audit_platform(${sid}, ${now}, 'tenant.create', null, null, '{}'::jsonb)`,
  ],
  [
    'audit_list',
    'platform',
    (sid) => db`select * from audit_list(${sid}, null, 5, null, null, ${now})`,
  ],
  [
    'privacy_ack',
    'admin',
    async (sid) => {
      const [r] =
        await db`select privacy_ack(${sid}, ${PRIVACY_VERSION}::smallint, '10.0.0.1', ${now}) as ok`;
      if (r?.ok !== true) throw new Error('session required');
    },
  ],
];

test('FR-22/FR-23: worst case 4 functions × 6 session states — only valid and idle 30:00 pass', async () => {
  let n = 0;
  for (const [name, key, call] of FUNCS) {
    for (const state of STATES) {
      if (state === 'bank disabled' && key === 'platform') continue; // a platform admin has no bank
      await h.reset(dbs);
      ids = await h.seed(dbs, { acked: false });
      const sid = h.sha256(await sessionIn(state, key));
      const ok = state === 'valid' || state === 'idle 30:00';
      if (ok) await call(sid);
      else await assert.rejects(call(sid), /session required/, `${name} ${state}`);
      n++;
    }
  }
  assert.equal(n, 22);
});

test('FR-22: an unknown session is refused by every session-trusting function', async () => {
  for (const [name, , call] of FUNCS) {
    await assert.rejects(call(randomBytes(32)), /session required/, name);
  }
  assert.equal((await rows()).length, 0);
});

test('FR-22: session_trusted() is internal — the app role cannot call it', async () => {
  const [r] = await owner`select has_function_privilege('beh_app',
    'session_trusted(bytea, timestamptz)', 'execute') as ok`;
  assert.equal(r?.ok, false);
});
