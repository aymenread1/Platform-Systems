// Shared fixtures for the T-03 integration tests: two active banks, one disabled bank, every role,
// and sessions inserted directly (as the owner) with a chosen age and idle time. Since T-05 the
// seeded users have acknowledged the current privacy notice unless `seed(dbs, { acked: false })`.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { PRIVACY_VERSION } from '@beh/shared';
import postgres, { type TransactionSql } from 'postgres';
import { readSeed, seedContent } from '../../apps/server/src/db/content-seed.ts';
import { migrate } from '../../apps/server/src/db/migrate.ts';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import type { RateLimits } from '../../apps/server/src/rate-limit.ts';

export const appUrl = process.env.TEST_DATABASE_URL ?? '';
export const ownerUrl = process.env.TEST_MIGRATION_DATABASE_URL ?? '';
export const MIN = 60_000;
export const HOUR = 60 * MIN;

export const BANK_A = randomUUID();
export const BANK_B = randomUUID();
export const BANK_OFF = randomUUID();

export const USERS = {
  trainee: { email: 'trainee@bank-a.sa', bank: BANK_A, role: 'trainee', active: true },
  manager: { email: 'manager@bank-a.sa', bank: BANK_A, role: 'manager', active: true },
  admin: { email: 'admin@bank-a.sa', bank: BANK_A, role: 'bank_admin', active: true },
  disabled: { email: 'disabled@bank-a.sa', bank: BANK_A, role: 'trainee', active: false },
  adminB: { email: 'admin@bank-b.sa', bank: BANK_B, role: 'bank_admin', active: true },
  traineeB: { email: 'trainee@bank-b.sa', bank: BANK_B, role: 'trainee', active: true },
  inOffBank: { email: 'user@bank-off.sa', bank: BANK_OFF, role: 'trainee', active: true },
  platform: { email: 'root@platform.sa', bank: null, role: 'platform_admin', active: true },
} as const;
export type UserKey = keyof typeof USERS;

export function openDbs() {
  return {
    db: postgres(appUrl, { max: 10 }),
    owner: postgres(ownerUrl, { onnotice: () => undefined }),
  };
}
export type Dbs = ReturnType<typeof openDbs>;

export async function prepare({ db, owner }: Dbs): Promise<void> {
  assert.ok(appUrl && ownerUrl, 'TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL are required');
  for (const sql of [owner, db]) {
    const [row] = await sql`select current_database() as name`;
    assert.match(String(row?.name), /_test$/, 'tests must run against a *_test database');
  }
  await migrate(ownerUrl);
}

export async function reset(dbs: Dbs): Promise<void> {
  await dbs.owner`truncate sessions, otp_challenges, otp_verify_hits, privacy_acks, audit_login_bursts,
                           branch_managers, users, branches, tenants cascade`;
  await clearAudit(dbs);
}

/**
 * Test-only: empties the append-only audit log. Only the table owner can, by switching off the
 * guard trigger inside one transaction; the app role has no path to this at all.
 */
export async function clearAudit({ owner }: Dbs): Promise<void> {
  await owner.begin(async (tx) => {
    await tx`alter table audit_log disable trigger audit_log_no_truncate`;
    await tx`truncate audit_log`;
    await tx`alter table audit_log enable trigger audit_log_no_truncate`;
  });
}

/** Runs `fn` as the table owner with forced RLS lifted on `tables`, restored before commit. */
export async function unrestricted<T>(
  { owner }: Dbs,
  tables: string[],
  fn: (tx: TransactionSql) => Promise<T>,
): Promise<T> {
  return (await owner.begin(async (tx) => {
    for (const t of tables) await tx.unsafe(`alter table ${t} no force row level security`);
    const out = await fn(tx);
    for (const t of tables) await tx.unsafe(`alter table ${t} force row level security`);
    return out;
  })) as T;
}

/** Seeds the banks and users; returns user ids by key. */
export async function seed(
  dbs: Dbs,
  opts: { acked?: boolean } = {},
): Promise<Record<UserKey, string>> {
  const ids = {} as Record<UserKey, string>;
  for (const [bank, slug, active] of [
    [BANK_A, 'bank-a', true],
    [BANK_B, 'bank-b', true],
    [BANK_OFF, 'bank-off', false],
  ] as const) {
    await withTenant(dbs.owner, bank, async (tx) => {
      await tx`insert into tenants (id, slug, name_ar, name_en, seat_limit, active)
               values (${bank}, ${slug}, 'بنك', 'Bank', 100, ${active})`;
      const [b] = await tx`insert into branches (tenant_id, name) values (${bank}, 'الفرع')
                           returning id`;
      for (const [key, u] of Object.entries(USERS)) {
        if (u.bank !== bank) continue;
        const [r] =
          await tx`insert into users (tenant_id, email, full_name, role, branch_id, active)
          values (${bank}, ${u.email}, 'موظف', ${u.role}, ${b?.id}, ${u.active}) returning id`;
        ids[key as UserKey] = String(r?.id);
      }
    });
  }
  const [p] = await unrestricted(
    dbs,
    ['users'],
    (tx) => tx`insert into users (email, full_name, role)
               values (${USERS.platform.email}, 'Platform', 'platform_admin') returning id`,
  );
  ids.platform = String(p?.id);
  if (opts.acked ?? true) await ackAll(dbs, ids);
  return ids;
}

async function ackAll(dbs: Dbs, ids: Record<UserKey, string>): Promise<void> {
  await unrestricted(dbs, ['privacy_acks'], async (tx) => {
    for (const [key, id] of Object.entries(ids)) {
      await tx`insert into privacy_acks (user_id, tenant_id, version)
               values (${id}, ${USERS[key as UserKey].bank}, ${PRIVACY_VERSION})`;
    }
  });
}

export const sha256 = (token: string) => createHash('sha256').update(token).digest();

/** Inserts a session for `userId`, created `age` ms and last seen `idle` ms before `now`. */
export async function insertSession(
  dbs: Dbs,
  user: { id: string; bank: string | null },
  now: number,
  age = 0,
  idle = 0,
): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  const created = new Date(now - age);
  await unrestricted(
    dbs,
    ['sessions'],
    (tx) => tx`insert into sessions (id, user_id, tenant_id, created_at, last_seen_at, expires_at)
      values (${sha256(token)}, ${user.id}, ${user.bank}, ${created}, ${new Date(now - idle)},
              ${new Date(created.getTime() + 12 * HOUR)})`,
  );
  return token;
}

export async function sessionRow(dbs: Dbs, token: string) {
  const [row] = await unrestricted(
    dbs,
    ['sessions'],
    (tx) => tx`select * from sessions where id = ${sha256(token)}`,
  );
  return row;
}

export async function countRows(dbs: Dbs, table: string): Promise<number> {
  const [r] = await unrestricted(
    dbs,
    [table],
    (tx) => tx`select count(*)::int as n from ${tx(table)}`,
  );
  return Number(r?.n);
}

/**
 * T-07: makes sure the global content (FR-24 seed) is in the test database. `reset` never touches
 * content, so this is cheap after the first call (every item already exists: O(n) no-op inserts).
 */
export async function ensureContent({ owner }: Dbs): Promise<number> {
  return seedContent(owner, await readSeed());
}

const NO_LIMIT = { limit: Number.MAX_SAFE_INTEGER, windowMs: 60_000 };
/**
 * T-25: request limits no test reaches. The functional suites fire hundreds of requests from one
 * address, user and session in seconds (property and worst-case runs), far beyond real use; they
 * test behaviour, not limits. The limits themselves are tested at their boundaries in
 * limits-*.test.ts and tests/unit/rate-limit.test.ts.
 */
export const UNLIMITED: Partial<RateLimits> = {
  cookieIp: NO_LIMIT,
  badSessionIp: NO_LIMIT,
  learnWrite: NO_LIMIT,
  adminWrite: NO_LIMIT,
  userSearch: NO_LIMIT,
  importUpload: NO_LIMIT,
  exportTenant: NO_LIMIT,
  certificatePdfTenant: NO_LIMIT,
  sessionExports: Number.MAX_SAFE_INTEGER,
};
