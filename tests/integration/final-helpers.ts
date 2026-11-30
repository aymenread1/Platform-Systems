// T-19 / T-20 (FR-18, FR-19, FR-20): shared fixtures of the final-assessment and certificate
// tests — trainees with completed units (written as the owner), the answer key (read as the
// owner; the app never sends it), sheets that earn an exact weight, API calls with a fresh
// session at the moving clock, and the rows really stored (RLS lifted).
import { randomUUID } from 'node:crypto';
import { type FinalAttempt, finalAttemptSchema, parseContentBody } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as h from './helpers.ts';
import * as p from './placement-helpers.ts';

export const URL_VIEW = '/api/v1/learn/final';
export const URL_START = '/api/v1/learn/final/start';
export const urlSubmit = (id: string) => `/api/v1/learn/final/${id}/submit`;
export const URL_CERT = '/api/v1/learn/certificate';
export const urlAdminFinal = (id: string) => `/api/v1/admin/users/${id}/final`;
export const urlReset = (id: string) => `/api/v1/admin/users/${id}/final-reset`;
export const urlRevoke = (id: string) => `/api/v1/admin/certificates/${id}/revoke`;
export const MIN = 60_000;
export const DAY = 24 * 60 * MIN;

export interface User {
  id: string;
  bank: string;
}

/** A new trainee of `bank` (privacy acknowledged) with the first `units` published units done. */
export async function trainee(dbs: h.Dbs, bank: string, units: number): Promise<User> {
  const [id] = await p.addTrainees(dbs, bank, 1);
  const user = { id: String(id), bank };
  await completeUnits(dbs, user, units);
  return user;
}

export async function completeUnits(dbs: h.Dbs, u: User, n: number): Promise<void> {
  const units = await dbs.owner`select id from content_published where kind = 'unit'
                                order by position, id limit ${n}`;
  await withTenant(dbs.owner, u.bank, async (tx) => {
    for (const unit of units) {
      const [q] = await tx`
        insert into quiz_attempts (tenant_id, user_id, unit_id, unit_version, answers, correct,
                                   total, idem_key)
        values (${u.bank}, ${u.id}, ${unit.id}, 1, '[{"q":1}]', 3, 3, ${randomUUID()})
        returning id`;
      await tx`insert into unit_completions (tenant_id, user_id, unit_id, attempt_id)
               values (${u.bank}, ${u.id}, ${unit.id}, ${q?.id}) on conflict do nothing`;
    }
  });
}

export interface KeyRow {
  correct: number;
  weight: number;
  options: number;
  level: string;
}

/** Every published final question's answer, by id (owner connection). */
export async function answerKey({ owner }: h.Dbs): Promise<Map<string, KeyRow>> {
  const rows = await owner`select id, body from content_published where kind = 'final_q'`;
  return new Map(
    rows.map((r) => {
      const b = parseContentBody('final_q', r.body);
      const row = {
        correct: b.correct,
        weight: b.weight,
        options: b.options.length,
        level: b.level,
      };
      return [String(r.id), row];
    }),
  );
}

/**
 * Answers that earn exactly `weight` (heaviest questions first, greedy; the seeded weights 1–4,
 * five per level, reach every total 0–50). The rest are answered wrong.
 */
export function sheetFor(a: FinalAttempt, key: Map<string, KeyRow>, weight: number) {
  const order = [...a.questions].sort(
    (x, y) => (key.get(y.id)?.weight ?? 0) - (key.get(x.id)?.weight ?? 0),
  );
  let left = weight;
  const right = new Set<string>();
  for (const q of order) {
    const w = key.get(q.id)?.weight ?? 0;
    if (w <= left) {
      right.add(q.id);
      left -= w;
    }
  }
  if (left !== 0) throw new Error(`no subset with weight ${weight}`);
  return {
    answers: a.questions.map((q) => {
      const k = key.get(q.id) as KeyRow;
      return {
        questionId: q.id,
        answerIndex: right.has(q.id) ? k.correct : (k.correct + 1) % k.options,
      };
    }),
  };
}

export interface Api {
  server: FastifyInstance;
  dbs: h.Dbs;
  clock: p.Clock;
}

/** A session for `u` created now (the clock moves by days in these tests). */
export const session = (api: Api, u: { id: string; bank: string | null }) =>
  h.insertSession(api.dbs, u, api.clock.now);

export async function call(
  api: Api,
  u: { id: string; bank: string | null } | null,
  method: 'GET' | 'POST',
  url: string,
  payload?: unknown,
) {
  const headers: Record<string, string> = u
    ? { cookie: `__Host-sid=${await session(api, u)}` }
    : {};
  if (payload === undefined) return api.server.inject({ method, url, headers });
  headers['content-type'] = 'application/json';
  return api.server.inject({ method, url, headers, payload: JSON.stringify(payload) });
}

export async function start(api: Api, u: User) {
  const res = await call(api, u, 'POST', URL_START);
  return { res, attempt: res.statusCode < 300 ? finalAttemptSchema.parse(res.json()) : null };
}

export function submit(api: Api, u: User, attemptId: string, body: unknown) {
  return call(api, u, 'POST', urlSubmit(attemptId), body);
}

/** Starts, then submits a sheet earning `weight` of 50 (70% = 35). Returns both answers. */
export async function takeFinal(api: Api, u: User, key: Map<string, KeyRow>, weight: number) {
  const { res, attempt } = await start(api, u);
  if (!attempt) throw new Error(`start refused: ${res.statusCode} ${res.body}`);
  const sub = await submit(api, u, attempt.id, sheetFor(attempt, key, weight));
  return { attempt, sub };
}

export function verify(api: Api, path: string, ip = '203.0.113.9') {
  return api.server.inject({ method: 'GET', url: path, remoteAddress: ip });
}

export function attemptRows(dbs: h.Dbs) {
  return h.unrestricted(
    dbs,
    ['final_attempts'],
    (tx) => tx`select id, tenant_id, user_id, question_ids, question_versions, started_at,
                      deadline_at, submitted_at, score::float8 as score, level, answers
               from final_attempts order by started_at, id`,
  );
}

export function certRows(dbs: h.Dbs) {
  return h.unrestricted(
    dbs,
    ['certificates'],
    (tx) => tx`select id, tenant_id, user_id, program, serial, verify_token_hash, holder_name,
                      level, attempt_id, issued_at, revoked_at, revoke_reason
               from certificates order by serial`,
  );
}

export function auditRows(dbs: h.Dbs, prefix: string) {
  return h.unrestricted(
    dbs,
    ['audit_log'],
    (tx) => tx`select tenant_id, actor_id, action, target, meta from audit_log
               where action like ${`${prefix}%`} order by id`,
  );
}
