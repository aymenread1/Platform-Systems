// T-11 / FR-11: shared fixtures of the simulator integration tests — the grading key read as the
// owner (the app never sends it before a pick), run builders, API calls and stored rows.
import { randomUUID } from 'node:crypto';
import { type Grade, parseContentBody } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import * as h from './helpers.ts';
import { cookie } from './placement-helpers.ts';

export const URL_LIST = '/api/v1/learn/scenarios';
export const urlScenario = (id: string) => `/api/v1/learn/scenarios/${id}`;
export const urlCheck = (id: string, stepId: string) =>
  `/api/v1/learn/scenarios/${id}/steps/${stepId}/check`;
export const urlSubmit = (id: string) => `/api/v1/learn/scenarios/${id}/attempts`;

export interface StepKey {
  id: string;
  version: number;
  /** Option id by grade (each seeded step has exactly one option of each grade). */
  byGrade: Record<Grade, string>;
  feedback: Map<string, string>;
  /** Option text by option id. */
  texts: Map<string, string>;
  prompt: string;
}
export interface ScenarioKey {
  id: string;
  slug: string;
  level: string;
  steps: StepKey[];
}

/** Every published scenario with its grading key, in course order (owner connection). */
export async function scenarioKeys({ owner }: h.Dbs): Promise<ScenarioKey[]> {
  const rows = await owner`select id, body from content_published where kind = 'scenario'
                           order by position, id`;
  const out: ScenarioKey[] = [];
  for (const s of rows) {
    const steps = await owner`select id, version, body from content_published
                              where kind = 'step' and parent_id = ${s.id} order by position, id`;
    const body = parseContentBody('scenario', s.body);
    out.push({
      id: String(s.id),
      slug: body.slug,
      level: body.level,
      steps: steps.map((st) => {
        const b = parseContentBody('step', st.body);
        const byGrade = {} as Record<Grade, string>;
        for (const o of b.options) byGrade[o.grade] = o.id;
        return {
          id: String(st.id),
          version: Number(st.version),
          byGrade,
          feedback: new Map(b.options.map((o) => [o.id, o.feedback_ar])),
          texts: new Map(b.options.map((o) => [o.id, o.text])),
          prompt: b.prompt,
        };
      }),
    });
  }
  return out;
}

/** One pick per step with the given grades (cycled when shorter than the steps). */
export function run(s: ScenarioKey, grades: readonly Grade[]) {
  return s.steps.map((st, i) => ({
    stepId: st.id,
    version: st.version,
    optionId: st.byGrade[grades[i % grades.length] as Grade],
  }));
}

export const body = (picks: unknown, idemKey: unknown = randomUUID()) => ({ idemKey, picks });

export function get(server: FastifyInstance, url: string, token?: string) {
  return server.inject({ method: 'GET', url, headers: cookie(token) });
}

export function post(
  server: FastifyInstance,
  token: string | undefined,
  url: string,
  payload: unknown,
) {
  return server.inject({
    method: 'POST',
    url,
    headers: { ...cookie(token), 'content-type': 'application/json' },
    payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

export const submit = (
  server: FastifyInstance,
  token: string | undefined,
  id: string,
  p: unknown,
) => post(server, token, urlSubmit(id), p);

/** Attempt rows as the owner, RLS lifted (to count what really was stored). */
export function attemptRows(dbs: h.Dbs) {
  return h.unrestricted(
    dbs,
    ['scenario_attempts'],
    (tx) => tx`select id, tenant_id, user_id, scenario_id, scenario_version, picks, points,
                      max_points, score::float8 as score, idem_key, created_at
               from scenario_attempts order by created_at, id`,
  );
}

export function auditRows(dbs: h.Dbs) {
  return h.unrestricted(
    dbs,
    ['audit_log'],
    (tx) => tx`select tenant_id, actor_id, action, target, meta from audit_log
               where action = 'scenario.submit' order by id`,
  );
}
