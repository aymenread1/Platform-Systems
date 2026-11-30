// T-11 / FR-11: shared fixtures of the simulator integration tests — the grading key read as the
// owner (the app never sends it before a pick), run builders, API calls and stored rows.
import { randomUUID } from 'node:crypto';
import { type Grade, parseContentBody } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import * as h from './helpers.ts';
import { cookie } from './placement-helpers.ts';

export const URL_LIST = '/api/v1/learn/scenarios';
export const urlScenario = (id: string) => `/api/v1/learn/scenarios/${id}`;
export const urlRuns = (id: string) => `/api/v1/learn/scenarios/${id}/runs`;
export const urlCheck = (id: string, runId: string, stepId: string) =>
  `/api/v1/learn/scenarios/${id}/runs/${runId}/steps/${stepId}/check`;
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

export const body = (runId: unknown, idemKey: unknown = randomUUID()) => ({ idemKey, runId });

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

/** Starts a run of `sc`; returns its id (asserts 201). */
export async function startRun(server: FastifyInstance, token: string, sc: ScenarioKey) {
  const res = await post(server, token, urlRuns(sc.id), {});
  if (res.statusCode !== 201) throw new Error(`start run: ${res.statusCode} ${res.body}`);
  return String(res.json().runId);
}

/** Checks one step of a run with the option of `grade`. */
export const checkGrade = (
  server: FastifyInstance,
  token: string,
  sc: ScenarioKey,
  runId: string,
  i: number,
  grade: Grade,
) => {
  const st = sc.steps[i] as StepKey;
  return post(server, token, urlCheck(sc.id, runId, st.id), { optionId: st.byGrade[grade] });
};

/**
 * A whole run through the API: start, check every step with the given grades (cycled), and
 * return the run id ready to submit.
 */
export async function play(
  server: FastifyInstance,
  token: string,
  sc: ScenarioKey,
  grades: readonly Grade[],
): Promise<string> {
  const runId = await startRun(server, token, sc);
  for (const [i] of sc.steps.entries()) {
    const res = await checkGrade(server, token, sc, runId, i, grades[i % grades.length] as Grade);
    if (res.statusCode !== 200) throw new Error(`check: ${res.statusCode} ${res.body}`);
  }
  return runId;
}

/** Plays and submits a run; returns the submission's response. */
export async function playAndSubmit(
  server: FastifyInstance,
  token: string,
  sc: ScenarioKey,
  grades: readonly Grade[],
  idemKey: string = randomUUID(),
) {
  const runId = await play(server, token, sc, grades);
  return submit(server, token, sc.id, body(runId, idemKey));
}

/** Run and pick rows as the owner, RLS lifted. */
export function runRows(dbs: h.Dbs) {
  return h.unrestricted(
    dbs,
    ['scenario_runs'],
    (tx) => tx`select id, tenant_id, user_id, scenario_id, steps, status from scenario_runs
               order by created_at, id`,
  );
}

export function pickRows(dbs: h.Dbs) {
  return h.unrestricted(
    dbs,
    ['scenario_run_picks'],
    (tx) => tx`select tenant_id, run_id, step_id, step_version, option_id, grade
               from scenario_run_picks order by created_at`,
  );
}

/** Attempt rows as the owner, RLS lifted (to count what really was stored). */
export function attemptRows(dbs: h.Dbs) {
  return h.unrestricted(
    dbs,
    ['scenario_attempts'],
    (tx) => tx`select id, tenant_id, user_id, scenario_id, scenario_version, picks, points,
                      max_points, score::float8 as score, idem_key, run_id, created_at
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
