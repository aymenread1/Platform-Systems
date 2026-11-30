// T-24 (FR-23): shared fixtures of the data-export and anonymisation tests — a trainee with a row
// in EVERY table that can hold their personal data (written as the owner), API calls (DELETE
// included), and a scan of every text column of every table for given values.
import { randomBytes, randomUUID } from 'node:crypto';
import { PRIVACY_VERSION } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import { CLOCK } from './admin-helpers.ts';
import * as h from './helpers.ts';

export const urlExport = (id: string) => `/api/v1/admin/users/${id}/data-export`;
export const urlUser = (id: string) => `/api/v1/admin/users/${id}`;

/** One API call; `payload` strings are sent verbatim. */
export function call(
  server: FastifyInstance,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  token?: string,
  payload?: unknown,
) {
  const headers: Record<string, string> = token ? { cookie: `__Host-sid=${token}` } : {};
  if (payload === undefined) return server.inject({ method, url, headers });
  headers['content-type'] = 'application/json';
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return server.inject({ method, url, headers, payload: body });
}

export const erase = (server: FastifyInstance, id: string, token: string, confirm: unknown) =>
  call(server, 'DELETE', urlUser(id), token, { confirm });

export interface Person {
  id: string;
  bank: string;
  name: string;
  email: string;
  employeeNo: string;
  ip: string;
  /** The certificate's verify token (only its hash is stored). */
  verifyToken: string;
  sessionToken: string;
}

const hex = () => randomBytes(6).toString('hex');
let ipSeq = 0;

/** Published content ids of one kind (owner connection). */
async function contentIds(dbs: h.Dbs, kind: string, n: number): Promise<string[]> {
  const rows = await dbs.owner`select id from content_published where kind = ${kind}
                               order by position, id limit ${n}`;
  return rows.map((r) => String(r.id));
}

type Tx = Parameters<Parameters<typeof withTenant>[2]>[0];

async function learning(tx: Tx, p: Person, c: Record<string, string[]>): Promise<void> {
  const first = (k: string) => (c[k] ?? [])[0] as string;
  const [unit, term, scenario, step] = [
    first('unit'),
    first('term'),
    first('scenario'),
    first('step'),
  ];
  const placementQ = first('placement_q');
  await tx`insert into placement_attempts (tenant_id, user_id, answers, score, level, idem_key)
           values (${p.bank}, ${p.id}, ${tx.json([{ questionId: placementQ, version: 1, answerIndex: 2 }])},
                   55, 'B1', ${randomUUID()})`;
  const [q] =
    await tx`insert into quiz_attempts (tenant_id, user_id, unit_id, unit_version, answers,
                                                  correct, total, idem_key)
    values (${p.bank}, ${p.id}, ${unit}, 1, ${tx.json([{ questionId: unit, version: 1, answerIndex: 1 }])},
            3, 3, ${randomUUID()}) returning id`;
  await tx`insert into unit_completions (tenant_id, user_id, unit_id, attempt_id)
           values (${p.bank}, ${p.id}, ${unit}, ${q?.id})`;
  await tx`insert into vocab_boxes (tenant_id, user_id, term_id, box) values (${p.bank}, ${p.id}, ${term}, 2)`;
  const steps = tx.json([{ stepId: step, version: 1 }]);
  const [done] =
    await tx`insert into scenario_runs (tenant_id, user_id, scenario_id, scenario_version, steps, status)
    values (${p.bank}, ${p.id}, ${scenario}, 1, ${steps}, 'submitted') returning id`;
  const [open] =
    await tx`insert into scenario_runs (tenant_id, user_id, scenario_id, scenario_version, steps)
    values (${p.bank}, ${p.id}, ${scenario}, 1, ${steps}) returning id`;
  for (const run of [done?.id, open?.id]) {
    await tx`insert into scenario_run_picks (tenant_id, run_id, step_id, step_version, option_id, grade)
             values (${p.bank}, ${run}, ${step}, 1, ${randomUUID()}, 2)`;
  }
  await tx`insert into scenario_attempts (tenant_id, user_id, scenario_id, scenario_version, picks,
                                          points, max_points, score, idem_key, run_id)
    values (${p.bank}, ${p.id}, ${scenario}, 1, ${tx.json([{ stepId: step, grade: 2 }])}, 2, 2, 100,
            ${randomUUID()}, ${done?.id})`;
}

async function finalAndCertificate(tx: Tx, p: Person, c: Record<string, string[]>, admin: string) {
  const qs = c.final_q ?? [];
  const [f] = await tx`
    insert into final_attempts (tenant_id, user_id, question_ids, question_versions, started_at,
                                deadline_at, submitted_at, score, level, answers)
    values (${p.bank}, ${p.id}, ${qs}::uuid[], ${qs.map(() => 1)}::int[], ${new Date(CLOCK - 3_600_000)},
            ${new Date(CLOCK - 600_000)}, ${new Date(CLOCK - 1_200_000)}, 80, 'B2',
            ${qs.map((_, i) => i % 2)}::smallint[])
    returning id`;
  await tx`insert into certificates (tenant_id, user_id, program, verify_token_hash, holder_name,
                                     level, attempt_id)
           values (${p.bank}, ${p.id}, 'banking-english', ${h.sha256(p.verifyToken)}, ${p.name},
                   'B2', ${f?.id})`;
  await tx`insert into final_resets (tenant_id, user_id, actor_id) values (${p.bank}, ${p.id}, ${admin})`;
  const [imp] = await tx`
    insert into imports (tenant_id, created_by, total, valid, invalid, seats_needed, created_at, expires_at)
    values (${p.bank}, ${admin}, 1, 1, 0, 1, ${new Date(CLOCK)}, ${new Date(CLOCK + 3_600_000)})
    returning id`;
  await tx`insert into import_rows (import_id, tenant_id, row_no, full_name, email, role, branch, employee_no)
           values (${imp?.id}, ${p.bank}, 2, ${p.name}, ${p.email.toUpperCase()}, 'trainee', 'الفرع',
                   ${p.employeeNo})`;
}

/** Rows only the owner may write: acknowledgement, sign-in code, a session, an audit event. */
async function security(dbs: h.Dbs, p: Person): Promise<void> {
  await h.unrestricted(dbs, ['privacy_acks', 'otp_challenges', 'audit_log'], async (tx) => {
    await tx`insert into privacy_acks (user_id, tenant_id, version) values (${p.id}, ${p.bank}, ${PRIVACY_VERSION})`;
    await tx`insert into otp_challenges (email, code_hash, requested_ip, created_at, expires_at)
             values (${p.email}, ${randomBytes(32)}, ${p.ip}, ${new Date(CLOCK - 60_000)},
                     ${new Date(CLOCK + 540_000)})`;
    await tx`insert into audit_log (tenant_id, actor_id, action, ip, meta)
             values (${p.bank}, ${p.id}, 'auth.login.success', ${p.ip}, '{}')`;
  });
  p.sessionToken = await h.insertSession(dbs, { id: p.id, bank: p.bank }, CLOCK);
}

/**
 * A trainee of `bank` (its first branch) with unique name, email and employee number and a row in
 * every personal-data table. `admin` is the bank admin who reset their final and uploaded the
 * preview carrying them.
 */
export async function fullTrainee(dbs: h.Dbs, bank: string, admin: string): Promise<Person> {
  const tag = hex();
  const p: Person = {
    id: '',
    bank,
    name: `نورة اختبار ${tag}`,
    email: `n-${tag}@bank.test`,
    employeeNo: `EMP-${tag}`,
    ip: `198.51.${100 + Math.floor(ipSeq / 250)}.${1 + (ipSeq++ % 250)}`,
    verifyToken: randomBytes(32).toString('base64url'),
    sessionToken: '',
  };
  const kinds = ['unit', 'term', 'scenario', 'step', 'placement_q', 'final_q'];
  const c: Record<string, string[]> = {};
  for (const k of kinds) c[k] = await contentIds(dbs, k, k === 'final_q' ? 4 : 1);
  await withTenant(dbs.owner, bank, async (tx) => {
    const [u] = await tx`
      insert into users (tenant_id, email, full_name, role, branch_id, employee_no)
      values (${bank}, ${p.email}, ${p.name}, 'trainee', (select id from branches limit 1), ${p.employeeNo})
      returning id`;
    p.id = String(u?.id);
    await learning(tx, p, c);
    await finalAndCertificate(tx, p, c, admin);
  });
  await security(dbs, p);
  return p;
}

/** Every public table (RLS lifted) and its text-like columns. */
export async function textColumns(dbs: h.Dbs): Promise<Array<{ table: string; column: string }>> {
  const rows = await dbs.owner`
    select c.table_name as t, c.column_name as c from information_schema.columns c
    join information_schema.tables t on t.table_name = c.table_name and t.table_schema = c.table_schema
    where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
      and (c.data_type in ('text', 'character varying', 'jsonb', 'json', 'ARRAY')
           or c.udt_name = 'citext')
    order by 1, 2`;
  return rows.map((r) => ({ table: String(r.t), column: String(r.c) }));
}

/** Where (table.column) any of `needles` still appears, case-insensitive. O(Σ table sizes). */
export async function scan(dbs: h.Dbs, needles: string[]): Promise<string[]> {
  const cols = await textColumns(dbs);
  const tables = [...new Set(cols.map((c) => c.table))];
  return h.unrestricted(dbs, tables, async (tx) => {
    const hits: string[] = [];
    for (const { table, column } of cols) {
      for (const n of needles) {
        const [r] = await tx`select count(*)::int as k from ${tx(table)}
                             where strpos(lower(${tx(column)}::text), lower(${n})) > 0`;
        if (Number(r?.k) > 0) hits.push(`${table}.${column}:${n}`);
      }
    }
    return hits;
  });
}

/** Rows per table that reference `userId` through a user_id column (RLS lifted). */
export async function userRows(dbs: h.Dbs, userId: string): Promise<Record<string, number>> {
  const rows = await dbs.owner`
    select table_name as t from information_schema.columns
    where table_schema = 'public' and column_name = 'user_id' order by 1`;
  const tables = rows.map((r) => String(r.t));
  return h.unrestricted(dbs, tables, async (tx) => {
    const out: Record<string, number> = {};
    for (const t of tables) {
      const [r] = await tx`select count(*)::int as k from ${tx(t)} where user_id = ${userId}`;
      out[t] = Number(r?.k);
    }
    return out;
  });
}
