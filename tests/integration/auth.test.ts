// T-02 / FR-01 (critical): OTP request and verification against the real database.
// Worst case (robust, 7^n): verification depends on three interacting variables, elapsed time
// since the code was issued, prior wrong attempts, and whether the submitted code is right.
// Time and attempts take 7 values each; correctness is boolean, so the product is 7 × 7 × 2 = 98.
// Rate limits (per email, per IP) are separate conditions and get robust boundary values.
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { after, before, beforeEach, test } from 'node:test';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import postgres, { type Sql, type TransactionSql } from 'postgres';
import { buildApp } from '../../apps/server/src/app.ts';
import { migrate } from '../../apps/server/src/db/migrate.ts';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import type { Mailer } from '../../apps/server/src/modules/auth/mailer.ts';
import { clientKey } from '../../apps/server/src/modules/auth/service.ts';

const appUrl = process.env.TEST_DATABASE_URL ?? '';
const ownerUrl = process.env.TEST_MIGRATION_DATABASE_URL ?? '';
const db = postgres(appUrl, { max: 10 });
const owner = postgres(ownerUrl, { onnotice: () => undefined });

const KEY = Buffer.from('test-only-hmac-key-0123456789abcdef');
const MIN = 60_000;
const TTL = 10 * MIN;
const WINDOW = 15 * MIN;
const DAY = 24 * 60 * MIN;
let clock = Date.parse('2026-12-01T08:00:00.000Z');
const sent: Array<{ to: string; code: string }> = [];
const mailer: Mailer = {
  async sendOtp(to, code) {
    sent.push({ to, code });
  },
};
let server: FastifyInstance;

const BANK_A = randomUUID();
const BANK_OFF = randomUUID();
const USERS = {
  trainee: 'trainee@bank-a.sa',
  admin: 'admin@bank-a.sa',
  disabled: 'disabled@bank-a.sa',
  inDisabledBank: 'user@bank-off.sa',
  platform: 'root@platform.sa',
  unregistered: 'nobody@bank-a.sa',
};

before(async () => {
  assert.ok(appUrl && ownerUrl, 'TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL are required');
  for (const sql of [owner, db]) {
    const [row] = await sql`select current_database() as name`;
    assert.match(String(row?.name), /_test$/, 'tests must run against a *_test database');
  }
  await migrate(ownerUrl);
  server = await buildApp({
    sql: db,
    auth: {
      hmacKey: KEY,
      certKeys: { current: Buffer.alloc(32, 9) },
      mailer,
      now: () => new Date(clock),
    },
  });
});
beforeEach(async () => {
  await owner`truncate sessions, otp_challenges, otp_verify_hits, branch_managers, users, branches, tenants cascade`;
  sent.length = 0;
  clock += DAY;
  await seed();
});
after(async () => {
  await owner`truncate sessions, otp_challenges, otp_verify_hits, branch_managers, users, branches, tenants cascade`;
  await server.close();
  await db.end();
  await owner.end();
});

/** Runs `fn` as the table owner with forced RLS lifted on `tables`, restored before commit. */
async function unrestricted<T>(tables: string[], fn: (tx: TransactionSql) => Promise<T>) {
  return (await owner.begin(async (tx) => {
    for (const t of tables) await tx.unsafe(`alter table ${t} no force row level security`);
    const out = await fn(tx);
    for (const t of tables) await tx.unsafe(`alter table ${t} force row level security`);
    return out;
  })) as T;
}

async function seed() {
  for (const [id, slug, active] of [
    [BANK_A, 'bank-a', true],
    [BANK_OFF, 'bank-off', false],
  ] as const) {
    await withTenant(owner, id, async (tx) => {
      await tx`insert into tenants (id, slug, name_ar, name_en, seat_limit, active)
               values (${id}, ${slug}, 'بنك', 'Bank', 100, ${active})`;
      const [b] =
        await tx`insert into branches (tenant_id, name) values (${id}, 'الفرع') returning id`;
      const users: Array<[string, string, boolean]> =
        id === BANK_A
          ? [
              [USERS.trainee, 'trainee', true],
              [USERS.admin, 'bank_admin', true],
              [USERS.disabled, 'trainee', false],
            ]
          : [[USERS.inDisabledBank, 'trainee', true]];
      for (const [email, role, on] of users) {
        await tx`insert into users (tenant_id, email, full_name, role, branch_id, active)
                 values (${id}, ${email}, 'موظف', ${role}, ${b?.id}, ${on})`;
      }
    });
  }
  await unrestricted(
    ['users'],
    (tx) => tx`insert into users (email, full_name, role)
    values (${USERS.platform}, 'Platform', 'platform_admin')`,
  );
}

function requestCode(email: string, ip = '10.0.0.1') {
  return server.inject({
    method: 'POST',
    url: '/api/v1/auth/otp/request',
    payload: { email },
    remoteAddress: ip,
  });
}
function verify(email: string, code: string, ip = '10.0.0.1') {
  return server.inject({
    method: 'POST',
    url: '/api/v1/auth/otp/verify',
    payload: { email, code },
    remoteAddress: ip,
  });
}
function lastCode(email: string): string {
  const hit = sent.filter((m) => m.to === email).at(-1);
  assert.ok(hit, `a code was mailed to ${email}`);
  return hit.code;
}
function wrong(code: string): string {
  return String((Number(code) + 1) % 1_000_000).padStart(6, '0');
}
async function sessionCount(): Promise<number> {
  const [r] = await unrestricted(['sessions'], (tx) => tx`select count(*)::int as n from sessions`);
  return Number(r?.n);
}
async function challenges(email: string) {
  return unrestricted(
    ['otp_challenges'],
    (tx) => tx`select * from otp_challenges where email = ${email} order by id`,
  );
}

test('FR-01: active user requests a code → 202 and a 6-digit code is mailed', async () => {
  const res = await requestCode(USERS.trainee);
  assert.equal(res.statusCode, 202);
  assert.equal(sent.length, 1);
  assert.match(lastCode(USERS.trainee), /^[0-9]{6}$/);
});

test('FR-01: response is identical for active, unknown, disabled, disabled-bank and mixed-case emails', async () => {
  const emails = [
    USERS.trainee,
    USERS.unregistered,
    USERS.disabled,
    USERS.inDisabledBank,
    USERS.admin.toUpperCase(),
  ];
  const shapes = [];
  for (const email of emails) {
    const res = await requestCode(email);
    const { date: _d, ...headers } = res.headers;
    shapes.push({ status: res.statusCode, body: res.body, headers });
  }
  for (const s of shapes) assert.deepEqual(s, shapes[0]);
  assert.deepEqual(
    sent.map((m) => m.to),
    [USERS.trainee, USERS.admin],
  );
});

test('FR-01: correct code within 10 minutes → session cookie, role, and session row', async () => {
  await requestCode(USERS.trainee);
  clock += 3 * MIN;
  const res = await verify(USERS.trainee, lastCode(USERS.trainee));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { role: 'trainee' });
  const cookie = String(res.headers['set-cookie']);
  const m =
    /^__Host-sid=([A-Za-z0-9_-]{43}); Path=\/; Max-Age=43200; HttpOnly; Secure; SameSite=Lax$/.exec(
      cookie,
    );
  assert.ok(m, cookie);
  assert.equal(res.headers['cache-control'], 'no-store');
  const token = m[1] ?? '';
  const rows = await withTenant(owner, BANK_A, (tx) => tx`select * from sessions`);
  assert.equal(rows.length, 1);
  const s = rows[0];
  assert.deepEqual(s?.id, createHash('sha256').update(token).digest());
  assert.equal(s?.tenant_id, BANK_A);
  assert.equal(s?.created_at.getTime(), clock);
  assert.equal(s?.expires_at.getTime(), clock + 12 * 60 * MIN);
});

test('FR-01: platform admin (no bank) can sign in', async () => {
  await requestCode(USERS.platform);
  const res = await verify(USERS.platform, lastCode(USERS.platform));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { role: 'platform_admin' });
  const [s] = await unrestricted(['sessions'], (tx) => tx`select tenant_id from sessions`);
  assert.equal(s?.tenant_id, null);
});

test('FR-01: a used code is rejected with the generic message and no new session', async () => {
  await requestCode(USERS.trainee);
  const code = lastCode(USERS.trainee);
  assert.equal((await verify(USERS.trainee, code)).statusCode, 200);
  const again = await verify(USERS.trainee, code);
  assert.equal(again.statusCode, 401);
  assert.equal(again.headers['set-cookie'], undefined);
  assert.equal(await sessionCount(), 1);
});

test('FR-01: failures share one generic 401 body (wrong, used, expired, unknown email)', async () => {
  await requestCode(USERS.trainee);
  const code = lastCode(USERS.trainee);
  const bodies = [
    (await verify(USERS.trainee, wrong(code))).body,
    (await verify(USERS.unregistered, code)).body,
  ];
  await verify(USERS.trainee, code);
  bodies.push((await verify(USERS.trainee, code)).body);
  await requestCode(USERS.admin);
  clock += TTL + 1;
  bodies.push((await verify(USERS.admin, lastCode(USERS.admin))).body);
  for (const b of bodies) assert.equal(b, bodies[0]);
  assert.match(bodies[0] ?? '', /"status":401/);
});

test('FR-01: 5 wrong attempts invalidate the code, so a correct 6th attempt is rejected', async () => {
  await requestCode(USERS.trainee);
  const code = lastCode(USERS.trainee);
  for (let i = 0; i < 5; i++)
    assert.equal((await verify(USERS.trainee, wrong(code))).statusCode, 401);
  assert.equal((await verify(USERS.trainee, code)).statusCode, 401);
  assert.equal((await challenges(USERS.trainee))[0]?.attempts, 5);
});

test('FR-01: 4 wrong attempts then the correct 5th attempt succeeds', async () => {
  await requestCode(USERS.trainee);
  const code = lastCode(USERS.trainee);
  for (let i = 0; i < 4; i++) await verify(USERS.trainee, wrong(code));
  assert.equal((await verify(USERS.trainee, code)).statusCode, 200);
});

// Robust worst case: 7 elapsed times × 7 prior wrong attempts × right/wrong final code.
const ELAPSED = [0, 1, 5 * MIN, TTL - 1, TTL, TTL + 1, TTL + MIN];
const PRIOR_WRONG = [0, 1, 2, 3, 4, 5, 6];
test('FR-01: worst case 7×7×2 — success iff elapsed ≤ 10:00, prior wrong < 5, code right', async () => {
  let n = 0;
  for (const elapsed of ELAPSED) {
    for (const prior of PRIOR_WRONG) {
      for (const right of [true, false]) {
        clock += DAY;
        await requestCode(USERS.trainee);
        const code = lastCode(USERS.trainee);
        for (let i = 0; i < prior; i++) await verify(USERS.trainee, wrong(code));
        clock += elapsed;
        const res = await verify(USERS.trainee, right ? code : wrong(code));
        const expected = elapsed <= TTL && prior < 5 && right ? 200 : 401;
        assert.equal(res.statusCode, expected, `elapsed=${elapsed} prior=${prior} right=${right}`);
        n++;
      }
    }
  }
  assert.equal(n, 98);
});

/** Requests codes for `email` until its newest differs from `other` (a 1-in-a-million tie). */
async function requestDistinct(email: string, other: string): Promise<string> {
  let code = other;
  for (let i = 0; i < 2 && code === other; i++) {
    await requestCode(email);
    code = lastCode(email);
  }
  assert.notEqual(code, other);
  return code;
}

test('FR-01: only the newest code is valid', async () => {
  await requestCode(USERS.trainee);
  const first = lastCode(USERS.trainee);
  const second = await requestDistinct(USERS.trainee, first);
  assert.equal((await verify(USERS.trainee, first)).statusCode, 401);
  assert.equal((await verify(USERS.trainee, second)).statusCode, 200);
});

test('FR-01: newest means issued last, even if the app clock went backwards in between', async () => {
  await requestCode(USERS.trainee);
  const first = lastCode(USERS.trainee);
  clock -= 1000;
  const second = await requestDistinct(USERS.trainee, first);
  assert.equal((await verify(USERS.trainee, first)).statusCode, 401);
  assert.equal((await verify(USERS.trainee, second)).statusCode, 200);
});

test('FR-01: a code issued to one email does not sign in another', async () => {
  await requestCode(USERS.trainee);
  const traineeCode = lastCode(USERS.trainee);
  const adminCode = await requestDistinct(USERS.admin, traineeCode);
  assert.equal((await verify(USERS.admin, traineeCode)).statusCode, 401);
  assert.equal((await verify(USERS.admin, adminCode)).statusCode, 200);
});

test('FR-01: user or bank disabled after the code was sent → 401 and no session', async () => {
  await requestCode(USERS.trainee);
  await requestCode(USERS.admin);
  await withTenant(
    owner,
    BANK_A,
    (tx) => tx`update users set active = false where email = ${USERS.trainee}`,
  );
  assert.equal((await verify(USERS.trainee, lastCode(USERS.trainee))).statusCode, 401);
  await withTenant(owner, BANK_A, (tx) => tx`update tenants set active = false`);
  assert.equal((await verify(USERS.admin, lastCode(USERS.admin))).statusCode, 401);
  assert.equal(await sessionCount(), 0);
});

test('FR-01: the code is stored only as an email-bound HMAC, never in plain text', async () => {
  await requestCode(USERS.trainee);
  const code = lastCode(USERS.trainee);
  const [row] = await challenges(USERS.trainee);
  assert.ok(row);
  assert.ok(!JSON.stringify(row).includes(code));
  const expected = createHmac('sha256', KEY).update(`${USERS.trainee}\n${code}`).digest();
  assert.deepEqual(row.code_hash, expected);
  assert.notDeepEqual(row.code_hash, createHash('sha256').update(code).digest());
});

// Per-email limit: 3 codes per rolling 15 minutes, identical for unknown emails.
for (const email of [USERS.trainee, USERS.unregistered]) {
  test(`FR-01: 3 codes per email per 15 min (${email === USERS.trainee ? 'registered' : 'unknown'}), boundaries 14:59 / 15:00`, async () => {
    const start = clock;
    for (let i = 0; i < 3; i++) assert.equal((await requestCode(email)).statusCode, 202);
    const fourth = await requestCode(email);
    assert.equal(fourth.statusCode, 429);
    assert.equal(fourth.headers['retry-after'], '900');
    clock = start + WINDOW - 1000;
    const late = await requestCode(email);
    assert.equal(late.statusCode, 429);
    assert.equal(late.headers['retry-after'], '1');
    clock = start + WINDOW;
    assert.equal((await requestCode(email)).statusCode, 202);
  });
}

test('FR-01: 20 requests per IP per 15 min → 19, 20 accepted, 21 rejected, other IP unaffected', async () => {
  for (let i = 1; i <= 20; i++) {
    assert.equal((await requestCode(`user${i}@bank-a.sa`, '10.9.9.9')).statusCode, 202, `#${i}`);
  }
  assert.equal((await requestCode('user21@bank-a.sa', '10.9.9.9')).statusCode, 429);
  assert.equal((await requestCode('user21@bank-a.sa', '10.9.9.8')).statusCode, 202);
  clock += WINDOW;
  assert.equal((await requestCode('user22@bank-a.sa', '10.9.9.9')).statusCode, 202);
});

async function fillIpLimit(ip: string) {
  for (let i = 1; i <= 20; i++) {
    assert.equal((await requestCode(`fill${i}@bank-a.sa`, ip)).statusCode, 202, `#${i}`);
  }
}

test('FR-01: IPv4-mapped IPv6 counts as the same IPv4 client', async () => {
  await fillIpLimit('10.7.7.7');
  assert.equal((await requestCode(USERS.trainee, '::ffff:10.7.7.7')).statusCode, 429);
});

test('FR-01: IPv6 clients are limited per /64, so rotating inside it does not help', async () => {
  for (let i = 1; i <= 20; i++) {
    const res = await requestCode(`v6-${i}@bank-a.sa`, `2001:db8:1:1::${i.toString(16)}`);
    assert.equal(res.statusCode, 202, `#${i}`);
  }
  assert.equal((await requestCode(USERS.trainee, '2001:db8:1:1:ffff::1')).statusCode, 429);
  assert.equal((await requestCode(USERS.trainee, '2001:db8:1:2::1')).statusCode, 202);
});

test('FR-01: rate-limit key strips an IPv6 zone and unwraps IPv4-mapped addresses', () => {
  assert.equal(clientKey('fe80::1%eth0'), 'fe80::1');
  assert.equal(clientKey('::ffff:192.0.2.9'), '192.0.2.9');
  assert.equal(clientKey('::FFFF:192.0.2.9'), '192.0.2.9');
  assert.equal(clientKey('192.0.2.9'), '192.0.2.9');
  assert.equal(clientKey('2001:db8::1'), '2001:db8::1');
});

test('FR-01: behind a trusted proxy the limit keys on X-Forwarded-For; others cannot spoof it', async () => {
  const proxied = await buildApp({
    sql: db,
    trustProxy: ['10.0.0.0/8'],
    auth: {
      hmacKey: KEY,
      certKeys: { current: Buffer.alloc(32, 9) },
      mailer,
      now: () => new Date(clock),
    },
  });
  const send = (email: string, remoteAddress: string, xff: string) =>
    proxied.inject({
      method: 'POST',
      url: '/api/v1/auth/otp/request',
      payload: { email },
      remoteAddress,
      headers: { 'x-forwarded-for': xff },
    });
  try {
    for (let i = 1; i <= 20; i++) {
      assert.equal((await send(`p${i}@bank-a.sa`, '10.0.0.5', '203.0.113.7')).statusCode, 202);
    }
    assert.equal((await send('p21@bank-a.sa', '10.0.0.5', '203.0.113.7')).statusCode, 429);
    assert.equal((await send('p21@bank-a.sa', '10.0.0.5', '203.0.113.8')).statusCode, 202);
    // An untrusted client is keyed on its own address whatever header it sends.
    for (let i = 1; i <= 20; i++) {
      const res = await send(`s${i}@bank-a.sa`, '198.51.100.9', `192.0.2.${i}`);
      assert.equal(res.statusCode, 202);
    }
    assert.equal((await send('s21@bank-a.sa', '198.51.100.9', '192.0.2.99')).statusCode, 429);
  } finally {
    await proxied.close();
  }
});

const invalidBodies: Array<[string, string, unknown]> = [
  ['request without body', '/api/v1/auth/otp/request', undefined],
  ['request with bad email', '/api/v1/auth/otp/request', { email: 'nope' }],
  ['request with extra field', '/api/v1/auth/otp/request', { email: USERS.trainee, x: 1 }],
  ['request with array', '/api/v1/auth/otp/request', [USERS.trainee]],
  ['verify with short code', '/api/v1/auth/otp/verify', { email: USERS.trainee, code: '12345' }],
  [
    'verify with arabic digits',
    '/api/v1/auth/otp/verify',
    { email: USERS.trainee, code: '١٢٣٤٥٦' },
  ],
  ['verify with numeric code', '/api/v1/auth/otp/verify', { email: USERS.trainee, code: 123456 }],
  ['verify without email', '/api/v1/auth/otp/verify', { code: '123456' }],
];
for (const [label, url, payload] of invalidBodies) {
  test(`FR-01: ${label} → 422 problem+json, nothing stored or mailed`, async () => {
    const res = await server.inject({ method: 'POST', url, payload: payload as object });
    assert.equal(res.statusCode, 422);
    assert.match(String(res.headers['content-type']), /application\/problem\+json/);
    assert.equal(sent.length, 0);
    assert.equal((await challenges(USERS.trainee)).length, 0);
  });
}

test('FR-01: malformed JSON → 400 problem+json', async () => {
  const res = await server.inject({
    method: 'POST',
    url: '/api/v1/auth/otp/request',
    headers: { 'content-type': 'application/json' },
    payload: '{"email":',
  });
  assert.equal(res.statusCode, 400);
  assert.match(String(res.headers['content-type']), /application\/problem\+json/);
});

test('FR-01: injection-shaped but valid email is handled as data', async () => {
  const email = "o'brien+test@bank-a.sa";
  assert.equal((await requestCode(email)).statusCode, 202);
  assert.equal((await challenges(email)).length, 1);
});

test('FR-01: 10 concurrent verifies of the right code create exactly one session', async () => {
  await requestCode(USERS.trainee);
  const code = lastCode(USERS.trainee);
  const results = await Promise.all(Array.from({ length: 10 }, () => verify(USERS.trainee, code)));
  assert.equal(results.filter((r) => r.statusCode === 200).length, 1);
  assert.equal(await sessionCount(), 1);
});

// Each guess comes from its own address so the per-IP verify limit (T-03) does not mask the
// per-code attempt counter under test here; the per-IP limit has its own stress test below.
test('FR-01: stress — 200 concurrent wrong guesses count exactly 5 attempts and burn the code', async () => {
  await requestCode(USERS.trainee);
  const code = lastCode(USERS.trainee);
  const results = await Promise.all(
    Array.from({ length: 200 }, (_, i) => verify(USERS.trainee, wrong(code), `10.2.0.${i + 1}`)),
  );
  assert.ok(results.every((r) => r.statusCode === 401));
  assert.equal((await challenges(USERS.trainee))[0]?.attempts, 5);
  assert.equal((await verify(USERS.trainee, code)).statusCode, 401);
});

test('FR-01: 10 concurrent code requests for one email issue exactly 3 codes', async () => {
  const results = await Promise.all(Array.from({ length: 10 }, () => requestCode(USERS.trainee)));
  assert.equal(results.filter((r) => r.statusCode === 202).length, 3);
  assert.equal((await challenges(USERS.trainee)).length, 3);
});

test('FR-01: property — verification outcome matches the model for any attempt sequence', async () => {
  const step = fc.oneof(
    fc.constant({ kind: 'wrong' as const }),
    fc.constant({ kind: 'right' as const }),
    fc.integer({ min: 0, max: 4 * MIN }).map((ms) => ({ kind: 'wait' as const, ms })),
  );
  await fc.assert(
    fc.asyncProperty(fc.array(step, { maxLength: 12 }), async (steps) => {
      clock += DAY;
      await requestCode(USERS.trainee);
      const code = lastCode(USERS.trainee);
      const model = { elapsed: 0, attempts: 0, used: false };
      for (const s of steps) {
        if (s.kind === 'wait') {
          clock += s.ms;
          model.elapsed += s.ms;
          continue;
        }
        const live = !model.used && model.attempts < 5 && model.elapsed <= TTL;
        const res = await verify(USERS.trainee, s.kind === 'right' ? code : wrong(code));
        const ok = live && s.kind === 'right';
        assert.equal(res.statusCode, ok ? 200 : 401);
        if (ok) model.used = true;
        else if (live) model.attempts++;
      }
    }),
    { numRuns: 25 },
  );
});

const mailErrors: Array<[string, (to: string) => Error, string | undefined]> = [
  ['plain error', (to) => new Error(`550 mailbox ${to} unavailable`), undefined],
  [
    'SMTP error with a code',
    (to) => Object.assign(new Error(`rejected ${to}`), { code: 'EENVELOPE' }),
    'EENVELOPE',
  ],
];
for (const [label, makeError, loggedCode] of mailErrors) {
  test(`FR-01: mail failure (${label}) keeps the uniform 202 and logs no email address`, async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, done) {
        lines.push(String(chunk));
        done();
      },
    });
    const failing = await buildApp({
      sql: db,
      logger: { level: 'error', stream },
      auth: {
        hmacKey: KEY,
        certKeys: { current: Buffer.alloc(32, 9) },
        now: () => new Date(clock),
        mailer: {
          sendOtp: async (to) => {
            throw makeError(to);
          },
        },
      },
    });
    try {
      const res = await failing.inject({
        method: 'POST',
        url: '/api/v1/auth/otp/request',
        payload: { email: USERS.trainee },
      });
      assert.equal(res.statusCode, 202);
      await new Promise((r) => setImmediate(r));
      const entry = lines.map((l) => JSON.parse(l)).find((l) => l.msg === 'otp mail failed');
      assert.ok(entry, 'failure is logged');
      assert.equal(entry.code, loggedCode);
      assert.ok(lines.every((l) => !l.includes(USERS.trainee)));
    } finally {
      await failing.close();
    }
  });
}

// Database-level guarantees behind the login path.
async function asLogin<T>(sql: Sql, email: string, fn: (tx: TransactionSql) => Promise<T>) {
  return (await sql.begin(async (tx) => {
    await tx`select set_config('app.login_email', ${email}, true),
                    set_config('app.login_ip', '10.0.0.1', true)`;
    return fn(tx);
  })) as T;
}

// The app role may only call the two functions; every direct path is denied, even with the login
// settings forged, so a bug or injection in app code cannot reset attempts, reuse a code, read
// hashes, or mint a session.
const deniedToApp: Array<[string, (tx: TransactionSql) => Promise<unknown>]> = [
  ['read challenges', (tx) => tx`select * from otp_challenges`],
  ['reset attempts', (tx) => tx`update otp_challenges set attempts = 0`],
  ['un-use a code', (tx) => tx`update otp_challenges set used_at = null`],
  ['replace a hash', (tx) => tx`update otp_challenges set code_hash = ${Buffer.alloc(32)}`],
  ['delete challenges', (tx) => tx`delete from otp_challenges`],
  [
    'insert a challenge',
    (tx) => tx`insert into otp_challenges (email, code_hash, requested_ip, created_at, expires_at)
               values (${USERS.trainee}, ${Buffer.alloc(32)}, '10.0.0.1', now(), now() + interval '1 hour')`,
  ],
  [
    'insert a session',
    (tx) => tx`insert into sessions (id, user_id, tenant_id, created_at, last_seen_at, expires_at)
               values (${Buffer.alloc(32, 1)}, ${randomUUID()}, null, now(), now(), now() + interval '1 hour')`,
  ],
];
for (const [label, run] of deniedToApp) {
  test(`FR-01: app role cannot ${label}, even with forged login settings`, async () => {
    await requestCode(USERS.trainee);
    await assert.rejects(asLogin(db, USERS.trainee, run), /permission denied/);
  });
}

test('FR-01: forged login settings give the app role no view of users or banks', async () => {
  await asLogin(db, USERS.trainee, async (tx) => {
    assert.equal((await tx`select 1 from users`).length, 0);
    assert.equal((await tx`select 1 from tenants`).length, 0);
  });
});

test('FR-01: the login settings do not outlive a function call on a pooled connection', async () => {
  const single = postgres(appUrl, { max: 1 });
  try {
    await single`select retry_after from auth_request_otp(${USERS.trainee}, '10.0.0.1',
                 ${Buffer.alloc(32)}, ${new Date(clock)})`;
    const [s] = await single`select current_setting('app.login_email', true) as e,
                                    current_setting('app.login_ip', true) as i`;
    assert.ok(!s?.e && !s?.i, JSON.stringify(s));
  } finally {
    await single.end();
  }
});

test('FR-01: inside the functions, a session can only be inserted for the login user and bank', async () => {
  const ids = await withTenant(
    owner,
    BANK_A,
    (tx) => tx`select id, email from users where email in (${USERS.trainee}, ${USERS.admin})`,
  );
  const me = ids.find((u) => u.email === USERS.trainee)?.id;
  const other = ids.find((u) => u.email === USERS.admin)?.id;
  for (const [user, bank] of [
    [other, BANK_A],
    [me, BANK_OFF],
  ]) {
    await assert.rejects(
      asLogin(
        owner,
        USERS.trainee,
        (
          tx,
        ) => tx`insert into sessions (id, user_id, tenant_id, created_at, last_seen_at, expires_at)
                   values (${randomBytes(32)}, ${user}, ${bank}, now(), now(), now() + interval '1 hour')`,
      ),
      /row-level security/,
    );
  }
});

test('FR-01/FR-02: the app role holds no privilege on otp_challenges or sessions', async () => {
  const rows = await owner`
    select table_name, privilege_type from information_schema.role_table_grants
    where grantee = 'beh_app' and table_name in ('otp_challenges', 'sessions')
    order by table_name, privilege_type`;
  assert.deepEqual(
    rows.map((r) => `${r.table_name}:${r.privilege_type}`),
    [],
  );
  const cols = await owner`
    select count(*)::int as n from information_schema.column_privileges
    where grantee = 'beh_app' and table_name = 'otp_challenges'`;
  assert.equal(cols[0]?.n, 0);
});
