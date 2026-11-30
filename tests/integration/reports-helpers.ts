// T-17 / T-18 (FR-15, FR-16): fixtures of the report tests — a bank with named branches, managers
// assigned to some of them, trainees, and their activity written as the owner exactly as the app
// would store it (attempts fire the report_results triggers like real submissions).
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { TransactionSql } from 'postgres';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as a from './admin-helpers.ts';
import type * as h from './helpers.ts';

export const SUMMARY = '/api/v1/reports/summary';
export const TRAINEES = '/api/v1/reports/trainees';

export interface Content {
  units: string[];
  scenarios: string[];
}

/** Published units and scenarios in course order (owner connection). */
export async function content({ owner }: h.Dbs): Promise<Content> {
  const rows = await owner`select id, kind::text as kind from content_published
                           where kind in ('unit', 'scenario') order by position, id`;
  const of = (k: string) => rows.filter((r) => r.kind === k).map((r) => String(r.id));
  return { units: of('unit'), scenarios: of('scenario') };
}

export interface World {
  bank: string;
  branches: string[];
  admin: string;
  adminToken: string;
}

/** A bank with `branches` branches (named «فرع 1»…) and a signed-in bank admin. */
export async function world(dbs: h.Dbs, branches: number): Promise<World> {
  const bank = randomUUID();
  const out = await withTenant(dbs.owner, bank, async (tx) => {
    await tx`insert into tenants (id, slug, name_ar, name_en, seat_limit)
             values (${bank}, ${`r-${bank.slice(0, 8)}`}, 'بنك', 'Bank', 100000)`;
    const ids: string[] = [];
    for (let i = 1; i <= branches; i++) {
      const [b] = await tx`insert into branches (tenant_id, name) values (${bank}, ${`فرع ${i}`})
                           returning id`;
      ids.push(String(b?.id));
    }
    const [u] = await tx`insert into users (tenant_id, email, full_name, role)
      values (${bank}, ${`admin-${bank}@r.test`}, 'مسؤول', 'bank_admin') returning id`;
    return { branches: ids, admin: String(u?.id) };
  });
  return { bank, ...out, adminToken: await a.sessionFor(dbs, out.admin, bank) };
}

const inBank = <T>(dbs: h.Dbs, bank: string, fn: (tx: TransactionSql) => Promise<T>) =>
  withTenant(dbs.owner, bank, fn);

/** A signed-in manager of `branches` (possibly none). */
export async function manager(dbs: h.Dbs, w: World, branches: string[]) {
  const id = await inBank(dbs, w.bank, async (tx) => {
    const [u] = await tx`insert into users (tenant_id, email, full_name, role)
      values (${w.bank}, ${`m-${randomUUID()}@r.test`}, 'مدير', 'manager') returning id`;
    for (const b of branches) {
      await tx`insert into branch_managers (user_id, branch_id, tenant_id)
               values (${u?.id}, ${b}, ${w.bank})`;
    }
    return String(u?.id);
  });
  return { id, token: await a.sessionFor(dbs, id, w.bank) };
}

export interface TraineeSpec {
  name?: string;
  email?: string;
  employeeNo?: string | null;
  active?: boolean;
}

export async function trainee(dbs: h.Dbs, w: World, branch: string, s: TraineeSpec = {}) {
  return inBank(dbs, w.bank, async (tx) => {
    const [u] = await tx`
      insert into users (tenant_id, email, full_name, role, branch_id, employee_no, active)
      values (${w.bank}, ${s.email ?? `t-${randomUUID()}@r.test`}, ${s.name ?? 'متدرب'},
              'trainee', ${branch}, ${s.employeeNo ?? null}, ${s.active ?? true})
      returning id`;
    return String(u?.id);
  });
}

const AT = new Date('2026-06-15T09:00:00Z');

/** A unit quiz attempt (`correct` of `total`) at `at`. */
export async function quiz(
  dbs: h.Dbs,
  bank: string,
  user: string,
  unit: string,
  correct: number,
  total: number,
  at = AT,
): Promise<string> {
  const [r] = await inBank(
    dbs,
    bank,
    (tx) => tx`
    insert into quiz_attempts (tenant_id, user_id, unit_id, unit_version, answers, correct, total,
                               idem_key, created_at)
    values (${bank}, ${user}, ${unit}, 1, '[{"q":1}]', ${correct}, ${total}, ${randomUUID()}, ${at})
    returning id`,
  );
  return String(r?.id);
}

/** A completed unit: a passing 3/3 quiz attempt and its completion, both at `at`. */
export async function complete(dbs: h.Dbs, bank: string, user: string, unit: string, at = AT) {
  const attempt = await quiz(dbs, bank, user, unit, 3, 3, at);
  await inBank(
    dbs,
    bank,
    (tx) => tx`
    insert into unit_completions (tenant_id, user_id, unit_id, attempt_id, completed_at)
    values (${bank}, ${user}, ${unit}, ${attempt}, ${at})`,
  );
}

/** A simulator attempt with `score` percent (points scaled to 40 = 20 steps). */
export async function sim(
  dbs: h.Dbs,
  bank: string,
  user: string,
  scenario: string,
  score: number,
  at = AT,
) {
  await inBank(
    dbs,
    bank,
    (tx) => tx`
    insert into scenario_attempts (tenant_id, user_id, scenario_id, scenario_version, picks,
                                   points, max_points, score, idem_key, created_at)
    values (${bank}, ${user}, ${scenario}, 1, '[{"s":1}]', ${Math.floor((score * 40) / 100)}, 40,
            ${score}, ${randomUUID()}, ${at})`,
  );
}

export async function placement(dbs: h.Dbs, bank: string, user: string, level: string, at = AT) {
  await inBank(
    dbs,
    bank,
    (tx) => tx`
    insert into placement_attempts (tenant_id, user_id, answers, score, level, idem_key, created_at)
    values (${bank}, ${user}, '[{"p":1}]', 50, ${level}, ${randomUUID()}, ${at})`,
  );
}

/** A final attempt (T-19 writes these): submitted with `level`, or still open when null. */
export async function final(dbs: h.Dbs, bank: string, user: string, level: string | null, at = AT) {
  const deadline = new Date(at.getTime() + 40 * 60_000);
  await inBank(
    dbs,
    bank,
    (tx) => tx`
    insert into final_attempts (tenant_id, user_id, question_ids, question_versions, started_at,
                                deadline_at, submitted_at, score, level)
    values (${bank}, ${user}, ${[randomUUID()]}::uuid[], '{1}', ${new Date(at.getTime() - 60_000)},
            ${deadline}, ${level ? at : null}, ${level ? 80 : null}, ${level})`,
  );
}

/** GET with a session; the parsed JSON body and status. */
export async function get(server: FastifyInstance, url: string, token?: string) {
  const res = await a.call(server, 'GET', url, token);
  return { status: res.statusCode, body: res.json() };
}

export const qs = (params: Record<string, string | number | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};
