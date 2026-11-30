// T-09 / FR-09: shared fixtures of the unit integration tests — the answer key read as the owner
// (the app never sends it before grading), sheet builders, API calls and stored rows.
import { randomUUID } from 'node:crypto';
import { parseContentBody } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import * as h from './helpers.ts';
import { cookie } from './placement-helpers.ts';

export const URL_LIST = '/api/v1/learn/units';
export const urlUnit = (id: string) => `/api/v1/learn/units/${id}`;
export const urlSubmit = (id: string) => `/api/v1/learn/units/${id}/quiz-attempts`;

export interface QuizKey {
  id: string;
  version: number;
  correct: number;
  options: number;
}
export interface UnitKey {
  id: string;
  version: number;
  questions: QuizKey[];
}

/** Every published unit with its quiz answers, in course order (owner connection). */
export async function unitKeys({ owner }: h.Dbs): Promise<UnitKey[]> {
  const units = await owner`select id, version from content_published
                            where kind = 'unit' order by position, id`;
  const out: UnitKey[] = [];
  for (const u of units) {
    const qs = await owner`select id, version, body from content_published
                           where kind = 'quiz_q' and parent_id = ${u.id} order by position, id`;
    out.push({
      id: String(u.id),
      version: Number(u.version),
      questions: qs.map((q) => {
        const b = parseContentBody('quiz_q', q.body);
        return {
          id: String(q.id),
          version: Number(q.version),
          correct: b.correct,
          options: b.options.length,
        };
      }),
    });
  }
  return out;
}

/** One answer per question, the first `right` of them right and the rest the next option. */
export function sheet(unit: UnitKey, right: number) {
  return unit.questions.map((q, i) => ({
    questionId: q.id,
    version: q.version,
    answerIndex: i < right ? q.correct : (q.correct + 1) % q.options,
  }));
}

export const body = (answers: unknown, idemKey: unknown = randomUUID()) => ({ idemKey, answers });

export function get(server: FastifyInstance, url: string, token?: string) {
  return server.inject({ method: 'GET', url, headers: cookie(token) });
}

export function submit(
  server: FastifyInstance,
  token: string | undefined,
  unitId: string,
  payload: unknown,
) {
  return server.inject({
    method: 'POST',
    url: urlSubmit(unitId),
    headers: { ...cookie(token), 'content-type': 'application/json' },
    payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

/** Attempt rows as the owner, RLS lifted (to count what really was stored). */
export function attemptRows(dbs: h.Dbs) {
  return h.unrestricted(
    dbs,
    ['quiz_attempts'],
    (tx) => tx`select id, tenant_id, user_id, unit_id, unit_version, answers, correct, total,
                      idem_key, created_at from quiz_attempts order by created_at, id`,
  );
}

export function completionRows(dbs: h.Dbs) {
  return h.unrestricted(
    dbs,
    ['unit_completions'],
    (tx) => tx`select tenant_id, user_id, unit_id, attempt_id, completed_at
               from unit_completions order by completed_at, unit_id`,
  );
}

export function auditRows(dbs: h.Dbs) {
  return h.unrestricted(
    dbs,
    ['audit_log'],
    (tx) => tx`select tenant_id, actor_id, action, target, meta from audit_log
               where action = 'quiz.submit' order by id`,
  );
}
