// T-03 / FR-02 (critical): session lookup, idle and absolute expiry, revocation, /me, logout.
// Robust worst case 7×7×3 = 147 over the interacting variables idle time, session age and the
// user/bank status; a fast-check model of any request timeline; stress on concurrent touches.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import postgres from 'postgres';
import { buildApp } from '../../apps/server/src/app.ts';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import type { Mailer } from '../../apps/server/src/modules/auth/mailer.ts';
import * as h from './helpers.ts';

const { MIN, HOUR, USERS } = h;
const dbs = h.openDbs();
let clock = Date.parse('2026-12-01T08:00:00.000Z');
let ids: Record<h.UserKey, string>;
let server: FastifyInstance;
const sent: Array<{ to: string; code: string }> = [];
const mailer: Mailer = {
  async sendOtp(to, code) {
    sent.push({ to, code });
  },
};

before(async () => {
  await h.prepare(dbs);
  server = await buildApp({
    sql: dbs.db,
    allowedOrigins: ['http://localhost:5173'],
    auth: {
      hmacKey: Buffer.alloc(32, 7),
      certKeys: { current: Buffer.alloc(32, 9) },
      mailer,
      now: () => new Date(clock),
    },
  });
});
beforeEach(async () => {
  await h.reset(dbs);
  clock += 24 * HOUR;
  sent.length = 0;
  ids = await h.seed(dbs);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const session = (key: h.UserKey, age = 0, idle = 0) =>
  h.insertSession(dbs, { id: ids[key], bank: USERS[key].bank }, clock, age, idle);
const cookie = (token: string) => ({ cookie: `__Host-sid=${token}` });
const me = (token?: string) =>
  server.inject({ method: 'GET', url: '/api/v1/me', headers: token ? cookie(token) : {} });
const logout = (token?: string, headers: Record<string, string> = {}) =>
  server.inject({
    method: 'POST',
    url: '/api/v1/auth/logout',
    headers: { ...(token ? cookie(token) : {}), ...headers },
  });

test('FR-02: full flow — sign in, /me, logout, then the same cookie is refused', async () => {
  await server.inject({
    method: 'POST',
    url: '/api/v1/auth/otp/request',
    payload: { email: USERS.admin.email },
  });
  const code = sent.at(-1)?.code ?? '';
  const res = await server.inject({
    method: 'POST',
    url: '/api/v1/auth/otp/verify',
    payload: { email: USERS.admin.email, code },
  });
  const token = /__Host-sid=([^;]+)/.exec(String(res.headers['set-cookie']))?.[1] ?? '';
  const who = await me(token);
  assert.equal(who.statusCode, 200);
  assert.deepEqual(who.json(), { role: 'bank_admin', tenantId: h.BANK_A, privacyAcked: true });
  assert.equal(who.headers['cache-control'], 'no-store');
  const out = await logout(token);
  assert.equal(out.statusCode, 204);
  assert.equal(
    out.headers['set-cookie'],
    '__Host-sid=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
  );
  assert.equal(await h.sessionRow(dbs, token), undefined);
  assert.equal((await me(token)).statusCode, 401);
});

for (const [key, tenant] of [
  ['trainee', h.BANK_A],
  ['manager', h.BANK_A],
  ['admin', h.BANK_A],
  ['adminB', h.BANK_B],
  ['platform', null],
] as const) {
  test(`FR-02: /me returns role and bank for ${key}`, async () => {
    const res = await me(await session(key));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { role: USERS[key].role, tenantId: tenant, privacyAcked: true });
  });
}

// Idle boundaries named in the plan: 29:59 and 30:00 pass, 30:01 and 31:00 fail.
for (const [idle, ok] of [
  [29 * MIN + 59_000, true],
  [30 * MIN, true],
  [30 * MIN + 1000, false],
  [31 * MIN, false],
] as const) {
  test(`FR-02: idle ${idle / 1000}s → ${ok ? 200 : 401}`, async () => {
    const token = await session('trainee');
    clock += idle;
    const res = await me(token);
    assert.equal(res.statusCode, ok ? 200 : 401);
    const row = await h.sessionRow(dbs, token);
    if (ok) assert.equal(row?.last_seen_at.getTime(), clock);
    else assert.equal(row, undefined);
  });
}

// Robust worst case: 7 idle times × 7 ages × 3 statuses.
const IDLE = [0, 1, 15 * MIN, 30 * MIN - 1, 30 * MIN, 30 * MIN + 1, 31 * MIN];
const AGE = [0, 1, 6 * HOUR, 12 * HOUR - 1, 12 * HOUR, 12 * HOUR + 1, 13 * HOUR];
const STATUS: Array<[string, h.UserKey]> = [
  ['active', 'trainee'],
  ['user disabled', 'disabled'],
  ['bank disabled', 'inOffBank'],
];
test('FR-02: worst case 7×7×3 — valid iff idle ≤ 30:00, age ≤ 12:00 and user and bank active', async () => {
  let n = 0;
  for (const idle of IDLE) {
    for (const age of AGE) {
      for (const [status, key] of STATUS) {
        const token = await session(key, age, idle);
        const ok = idle <= 30 * MIN && age <= 12 * HOUR && status === 'active';
        const label = `idle=${idle} age=${age} ${status}`;
        assert.equal((await me(token)).statusCode, ok ? 200 : 401, label);
        const row = await h.sessionRow(dbs, token);
        assert.equal(row?.last_seen_at.getTime(), ok ? clock : undefined, label);
        n++;
      }
    }
  }
  assert.equal(n, 147);
});

test('FR-02: property — any request timeline matches the idle/absolute expiry model', async () => {
  const step = fc.oneof(
    fc.constant({ kind: 'request' as const }),
    fc.integer({ min: 0, max: 40 * MIN }).map((ms) => ({ kind: 'wait' as const, ms })),
  );
  await fc.assert(
    fc.asyncProperty(fc.array(step, { maxLength: 30 }), async (steps) => {
      clock += 24 * HOUR;
      const token = await session('trainee');
      const created = clock;
      let lastSeen = clock;
      let alive = true;
      for (const s of steps) {
        if (s.kind === 'wait') {
          clock += s.ms;
          continue;
        }
        const ok: boolean = alive && clock - lastSeen <= 30 * MIN && clock - created <= 12 * HOUR;
        assert.equal((await me(token)).statusCode, ok ? 200 : 401);
        if (ok) lastSeen = clock;
        else alive = false;
      }
    }),
    { numRuns: 30 },
  );
});

test('FR-02: a disabled user found on lookup loses every one of their sessions', async () => {
  const tokens = [await session('disabled'), await session('disabled')];
  assert.equal((await me(tokens[0])).statusCode, 401);
  for (const t of tokens) assert.equal(await h.sessionRow(dbs, t), undefined);
});

test('FR-02: disabling a user revokes their sessions at once; re-enabling does not revive them', async () => {
  const token = await session('trainee');
  const other = await session('admin');
  const setActive = (on: boolean) =>
    withTenant(
      dbs.owner,
      h.BANK_A,
      (tx) => tx`update users set active = ${on} where id = ${ids.trainee}`,
    );
  await setActive(false);
  assert.equal(await h.sessionRow(dbs, token), undefined);
  await setActive(true);
  assert.equal((await me(token)).statusCode, 401);
  assert.equal((await me(other)).statusCode, 200);
});

test('FR-02: disabling a platform admin (no bank) revokes their sessions too', async () => {
  const token = await session('platform');
  await h.unrestricted(
    dbs,
    ['users'],
    (tx) => tx`update users set active = false
                                                   where id = ${ids.platform}`,
  );
  assert.equal(await h.sessionRow(dbs, token), undefined);
});

test('FR-02: disabling a bank revokes all its sessions, other banks keep theirs', async () => {
  const a = [await session('trainee'), await session('admin')];
  const b = await session('adminB');
  await withTenant(dbs.owner, h.BANK_A, (tx) => tx`update tenants set active = false`);
  for (const t of a) assert.equal(await h.sessionRow(dbs, t), undefined);
  await withTenant(dbs.owner, h.BANK_A, (tx) => tx`update tenants set active = true`);
  assert.equal((await me(a[0])).statusCode, 401);
  assert.equal((await me(b)).statusCode, 200);
});

// Review finding: revocation must not depend on the caller's tenant context.
for (const [label, ctx] of [
  ['no tenant context', null],
  ['another bank set', h.BANK_B],
] as const) {
  test(`FR-02: disabling a bank revokes its sessions with ${label}`, async () => {
    const a = await session('admin');
    const b = await session('adminB');
    const setActive = (on: boolean) =>
      h.unrestricted(dbs, ['tenants'], async (tx) => {
        if (ctx) await tx`select set_config('app.tenant_id', ${ctx}, true)`;
        await tx`update tenants set active = ${on} where id = ${h.BANK_A}`;
        const [s] = await tx`select current_setting('app.tenant_id', true) as t`;
        assert.equal(s?.t || null, ctx, 'caller context is restored');
      });
    await setActive(false);
    assert.equal(await h.sessionRow(dbs, a), undefined);
    await setActive(true);
    assert.equal((await me(a)).statusCode, 401);
    assert.equal((await me(b)).statusCode, 200);
  });
}

test('FR-02: every 401 has the same problem body (no cookie, malformed, unknown, expired)', async () => {
  const expired = await session('trainee', 0, 31 * MIN);
  const responses = [
    await me(),
    await me('short'),
    await me('A'.repeat(43)),
    await me(expired),
    await logout(),
  ];
  for (const r of responses) {
    assert.equal(r.statusCode, 401);
    assert.match(String(r.headers['content-type']), /application\/problem\+json/);
    assert.equal(r.body, responses[0]?.body);
  }
  // A sent-but-invalid cookie is cleared; no cookie, nothing to clear.
  assert.equal(responses[0]?.headers['set-cookie'], undefined);
  assert.match(String(responses[3]?.headers['set-cookie']), /^__Host-sid=; Path=\/; Max-Age=0;/);
});

test('FR-02: logout ends only the current session — not the same user elsewhere, not bank B', async () => {
  const here = await session('admin');
  const elsewhere = await session('admin');
  const bankB = await session('adminB');
  assert.equal((await logout(here)).statusCode, 204);
  assert.equal((await logout(here)).statusCode, 401, 'second logout: session already gone');
  assert.equal((await me(elsewhere)).statusCode, 200);
  assert.equal((await me(bankB)).statusCode, 200);
});

test('FR-02: logout from a foreign origin is refused (403) and the session survives', async () => {
  const token = await session('trainee');
  const res = await logout(token, { origin: 'https://evil.example' });
  assert.equal(res.statusCode, 403);
  assert.equal((await me(token)).statusCode, 200);
  assert.equal((await logout(token, { origin: 'http://localhost:5173' })).statusCode, 204);
});

test('FR-02: 10 concurrent logouts of one session end it, none errors', async () => {
  const token = await session('trainee');
  const results = await Promise.all(Array.from({ length: 10 }, () => logout(token)));
  assert.ok(results.every((r) => r.statusCode === 204 || r.statusCode === 401));
  assert.ok(results.some((r) => r.statusCode === 204));
  assert.equal(await h.sessionRow(dbs, token), undefined);
});

test('FR-02: stress — 200 concurrent /me over two banks each answer with their own bank', async () => {
  const a = await session('admin');
  const b = await session('adminB');
  clock += 10 * MIN;
  const results = await Promise.all(
    Array.from({ length: 200 }, async (_, i) => {
      const res = await me(i % 2 ? b : a);
      return res.statusCode === 200 && res.json().tenantId === (i % 2 ? h.BANK_B : h.BANK_A);
    }),
  );
  assert.ok(results.every(Boolean));
  assert.equal((await h.sessionRow(dbs, a))?.last_seen_at.getTime(), clock);
});

test('FR-02: last_seen_at never moves backwards when the clock does', async () => {
  const token = await session('trainee');
  clock += 10 * MIN;
  await me(token);
  clock -= 5 * MIN;
  assert.equal((await me(token)).statusCode, 200);
  assert.equal((await h.sessionRow(dbs, token))?.last_seen_at.getTime(), clock + 5 * MIN);
});

test('FR-02: the app role cannot read, change or delete sessions directly, even with forged settings', async () => {
  const token = await session('admin');
  await dbs.db.begin(async (tx) => {
    await tx`select set_config('app.session_id', ${h.sha256(token).toString('hex')}, true),
                    set_config('app.session_user', ${ids.admin}, true)`;
    assert.equal((await tx`select 1 from users`).length, 0);
  });
  // No SELECT at all, even inside its own bank's transaction: lookups go through the functions.
  await assert.rejects(
    withTenant(dbs.db, h.BANK_A, (tx) => tx`select id from sessions`),
    /permission denied/,
  );
  for (const stmt of [
    'select 1 from sessions',
    'update sessions set last_seen_at = now()',
    'delete from sessions',
    'select auth_purge()',
  ]) {
    await assert.rejects(dbs.db.unsafe(stmt), /permission denied/, stmt);
  }
});

test('FR-02: the session settings do not outlive a lookup on a pooled connection', async () => {
  const token = await session('admin');
  const single = postgres(h.appUrl, { max: 1 });
  try {
    await single`select * from auth_session_touch(${h.sha256(token)}, ${new Date(clock)})`;
    const [s] = await single`select current_setting('app.session_id', true) as i,
                                    current_setting('app.session_user', true) as u`;
    assert.ok(!s?.i && !s?.u, JSON.stringify(s));
  } finally {
    await single.end();
  }
});
