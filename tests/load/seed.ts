// T-25 (NFR-01, TEST-ONLY): the production-like data set of the load tests — 5 banks, 2,000
// registered users (per bank: 10 branches, 2 bank admins, 8 managers, 390 trainees), the global
// content, a mix of past attempts (unit quizzes, simulator, placement, completions, a few finals),
// privacy notices acknowledged, and one session per user inserted directly as the table OWNER so
// k6 never drives the e-mail sign-in (FR-01 is not what is measured). This file is never imported
// by the server and is not part of the build: it lives in tests/, needs the owner's database URL,
// refuses a non-local host unless LOAD_ALLOW_REMOTE=1, and refuses any database whose name does
// not end in _test unless LOAD_DB_CONFIRM repeats the name (e.g. a staging database) (guards.ts).
// The session tokens go to tests/load/.data/ (gitignored); run.ts deletes them at the end.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { PRIVACY_VERSION } from '@beh/shared';
import postgres, { type TransactionSql } from 'postgres';
import { readSeed, seedContent } from '../../apps/server/src/db/content-seed.ts';
import { migrate } from '../../apps/server/src/db/migrate.ts';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import { assertLoadTarget } from './guards.ts';

export const BANKS = 5;
export const USERS_PER_BANK = 400;
const BRANCHES = 10;
const ADMINS = 2;
const MANAGERS = 8;
export const SESSIONS_FILE = new URL('./.data/sessions.json', import.meta.url);

export interface LoadSession {
  token: string;
  role: 'trainee' | 'manager' | 'bank_admin';
  bank: number;
}

const ownerUrl = process.env.LOAD_MIGRATION_DATABASE_URL || process.env.TEST_MIGRATION_DATABASE_URL;

async function guard(owner: postgres.Sql, url: string): Promise<void> {
  const [row] = await owner`select current_database() as name`;
  assertLoadTarget(url, String(row?.name), process.env);
}

/** Empties the bank data (content stays), as tests/integration/helpers.ts reset does. */
async function wipe(owner: postgres.Sql): Promise<void> {
  await owner`truncate sessions, otp_challenges, otp_verify_hits, privacy_acks,
                       branch_managers, users, branches, tenants cascade`;
  await owner.begin(async (tx) => {
    await tx`alter table audit_log disable trigger audit_log_no_truncate`;
    await tx`truncate audit_log`;
    await tx`alter table audit_log enable trigger audit_log_no_truncate`;
  });
}

async function people(tx: TransactionSql, bank: string, n: number): Promise<void> {
  await tx`insert into tenants (id, slug, name_ar, name_en, seat_limit)
           values (${bank}, ${`load-${n}`}, ${`بنك ${n}`}, ${`Bank ${n}`}, 1000)`;
  await tx`insert into branches (tenant_id, name, code)
           select ${bank}, 'فرع ' || g, 'L' || g from generate_series(1, ${BRANCHES}) g`;
  await tx`
    insert into users (tenant_id, email, full_name, role, branch_id, employee_no)
    select ${bank}, 'u' || g || '@bank' || ${n} || '.load', 'موظف ' || g,
           (case when g <= ${ADMINS} then 'bank_admin' when g <= ${ADMINS + MANAGERS} then 'manager'
                 else 'trainee' end)::user_role,
           b.ids[1 + g % ${BRANCHES}], 'E' || g
    from generate_series(1, ${USERS_PER_BANK}) g,
         (select array_agg(id order by name) ids from branches) b`;
  // Each manager runs one branch; the first two run two (a manager's report covers 1–2 branches).
  await tx`
    insert into branch_managers (user_id, branch_id, tenant_id)
    select m.id, b.ids[1 + (m.k - 1) % ${BRANCHES}], ${bank}
    from (select id, row_number() over (order by email) k from users where role = 'manager') m,
         (select array_agg(id order by name) ids from branches) b`;
}

/** ~40 attempts per trainee: quizzes on every unit, 4 simulator runs, 1–2 placements, a few finals. */
async function attempts(tx: TransactionSql, bank: string): Promise<void> {
  const ctx = tx`
    (select array_agg(id order by id) t, count(*)::int n from users where role = 'trainee') tr,
    (select array_agg(id order by position, id) u from content_published where kind = 'unit') un,
    (select array_agg(id order by position, id) s from content_published where kind = 'scenario') sc`;
  await tx`
    insert into quiz_attempts (tenant_id, user_id, unit_id, unit_version, answers, correct, total,
                               idem_key, created_at)
    select ${bank}, tr.t[1 + g % tr.n], un.u[1 + (g / tr.n) % 10], 1, '[{"q":1}]', g % 4, 3,
           gen_random_uuid(), now() - (g % 90) * interval '1 day'
    from generate_series(0, 30 * 390 - 1) g, ${ctx}`;
  await tx`
    insert into unit_completions (tenant_id, user_id, unit_id, attempt_id, completed_at)
    select distinct on (q.user_id, q.unit_id) ${bank}, q.user_id, q.unit_id, q.id, q.created_at
    from quiz_attempts q where q.correct >= 2 order by q.user_id, q.unit_id, q.created_at`;
  await tx`
    insert into scenario_attempts (tenant_id, user_id, scenario_id, scenario_version, picks, points,
                                   max_points, score, idem_key, created_at)
    select ${bank}, tr.t[1 + g % tr.n], sc.s[1 + (g / tr.n) % 4], 1, '[{"s":1}]', (g % 5) * 2, 8,
           (g % 5) * 25, gen_random_uuid(), now() - (g % 60) * interval '1 day'
    from generate_series(0, 6 * 390 - 1) g, ${ctx}`;
  await tx`
    insert into placement_attempts (tenant_id, user_id, answers, score, level, idem_key, created_at)
    select ${bank}, tr.t[1 + g % tr.n], '[{"p":1}]', (g % 4) * 30,
           (array['A2', 'B1', 'B2', 'C1'])[1 + g % 4], gen_random_uuid(),
           now() - (100 - g % 10) * interval '1 day'
    from generate_series(0, 2 * 390 - 1) g, ${ctx}`;
}

const LIFTED = ['users', 'tenants', 'sessions', 'privacy_acks'];

/** One session per user, last seen now (12-hour life, 30-minute idle: FR-02); notice acknowledged. */
async function sessions(owner: postgres.Sql): Promise<LoadSession[]> {
  const out: LoadSession[] = [];
  await owner.begin(async (tx) => {
    for (const t of LIFTED) await tx.unsafe(`alter table ${t} no force row level security`);
    const users = await tx`select u.id, u.tenant_id, u.role::text as role, t.slug
                           from users u join tenants t on t.id = u.tenant_id order by u.email`;
    const rows = users.map((u) => {
      const token = randomBytes(32).toString('base64url');
      out.push({ token, role: u.role, bank: Number(String(u.slug).slice(5)) });
      const now = new Date();
      return {
        id: createHash('sha256').update(token).digest(),
        user_id: u.id,
        tenant_id: u.tenant_id,
        created_at: now,
        last_seen_at: now,
        expires_at: new Date(now.getTime() + 12 * 3_600_000),
      };
    });
    const acks = users.map((u) => ({
      user_id: u.id,
      tenant_id: u.tenant_id,
      version: PRIVACY_VERSION,
    }));
    for (let i = 0; i < rows.length; i += 500) {
      await tx`insert into privacy_acks ${tx(acks.slice(i, i + 500))}`;
      await tx`insert into sessions ${tx(rows.slice(i, i + 500))}`;
    }
    for (const t of LIFTED) await tx.unsafe(`alter table ${t} force row level security`);
  });
  return out;
}

/** Migrates, wipes and seeds; writes the session tokens for k6. Returns the counts. */
export async function seedLoad(): Promise<{ users: number; attempts: number }> {
  if (!ownerUrl)
    throw new Error('LOAD_MIGRATION_DATABASE_URL or TEST_MIGRATION_DATABASE_URL is required');
  const owner = postgres(ownerUrl, { onnotice: () => undefined });
  try {
    await guard(owner, ownerUrl);
    await migrate(ownerUrl);
    await seedContent(owner, await readSeed());
    await wipe(owner);
    for (let n = 1; n <= BANKS; n++) {
      const id = randomUUID();
      await withTenant(owner, id, async (tx) => {
        await people(tx, id, n);
        await attempts(tx, id);
      });
    }
    await owner`vacuum analyze users, quiz_attempts, scenario_attempts, placement_attempts,
                report_results, unit_completions, sessions`;
    const list = await sessions(owner);
    await mkdir(new URL('./.data/', import.meta.url), { recursive: true });
    await writeFile(SESSIONS_FILE, JSON.stringify(list));
    // Owner statistics (no RLS involved): live rows per table.
    const [c] = await owner`select coalesce(sum(n_live_tup), 0)::int
                                     as attempts
      from pg_stat_user_tables
      where relname in ('quiz_attempts', 'scenario_attempts', 'placement_attempts')`;
    return { users: list.length, attempts: Number(c?.attempts) };
  } finally {
    await owner.end();
  }
}

if (import.meta.main) console.log('seeded', await seedLoad());
