// T-08 / FR-08: shared fixtures of the placement integration tests — the server with a movable
// clock, the answer key read as the owner (the app never sends it), sheet builders and extra
// trainees.
import { randomUUID } from 'node:crypto';
import { PRIVACY_VERSION, parseContentBody } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../apps/server/src/app.ts';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as h from './helpers.ts';

export const DAY = 24 * h.HOUR;
export const URL_VIEW = '/api/v1/learn/placement';
export const URL_SUBMIT = '/api/v1/learn/placement/attempts';

export interface Clock {
  now: number;
}

export function buildServer(dbs: h.Dbs, clock: Clock): Promise<FastifyInstance> {
  return buildApp({
    sql: dbs.db,
    rateLimits: h.UNLIMITED,
    auth: {
      hmacKey: Buffer.alloc(32, 7),
      certKeys: { current: Buffer.alloc(32, 9) },
      mailer: { sendOtp: async () => {} },
      now: () => new Date(clock.now),
    },
  });
}

export interface KeyRow {
  id: string;
  version: number;
  correct: number;
  weight: number;
  options: number;
}

/** The published placement questions with their answers, in test order (owner connection). */
export async function answerKey({ owner }: h.Dbs): Promise<KeyRow[]> {
  const rows = await owner`select id, version, body from content_published
                           where kind = 'placement_q' order by position, id`;
  return rows.map((r) => {
    const b = parseContentBody('placement_q', r.body);
    return {
      id: String(r.id),
      version: Number(r.version),
      correct: b.correct,
      weight: b.weight,
      options: b.options.length,
    };
  });
}

/** One answer per question: right where `right(i)` holds, otherwise the next option. */
export function sheet(key: KeyRow[], right: (i: number) => boolean) {
  return key.map((q, i) => ({
    questionId: q.id,
    version: q.version,
    answerIndex: right(i) ? q.correct : (q.correct + 1) % q.options,
  }));
}

/** Indexes of questions whose weights add up to `target` (greedy, heaviest first). */
export function pickWeight(key: KeyRow[], target: number): Set<number> {
  const order = key.map((q, i) => [q.weight, i] as const).sort((a, b) => b[0] - a[0]);
  const out = new Set<number>();
  let left = target;
  for (const [w, i] of order) {
    if (w <= left) {
      out.add(i);
      left -= w;
    }
  }
  if (left !== 0) throw new Error(`no subset with weight ${target}`);
  return out;
}

/** Adds `n` acknowledged trainees to `bank`; returns their ids. */
export async function addTrainees(dbs: h.Dbs, bank: string, n: number): Promise<string[]> {
  const ids = await withTenant(dbs.owner, bank, async (tx) => {
    const [b] = await tx`select id from branches limit 1`;
    const out: string[] = [];
    for (let i = 0; i < n; i++) {
      const [u] = await tx`insert into users (tenant_id, email, full_name, role, branch_id)
        values (${bank}, ${`t-${randomUUID()}@bank.test`}, 'متدرب', 'trainee', ${b?.id})
        returning id`;
      out.push(String(u?.id));
    }
    return out;
  });
  await h.unrestricted(dbs, ['privacy_acks'], async (tx) => {
    for (const id of ids) {
      await tx`insert into privacy_acks (user_id, tenant_id, version)
               values (${id}, ${bank}, ${PRIVACY_VERSION})`;
    }
  });
  return ids;
}

export const cookie = (token?: string) => (token ? { cookie: `__Host-sid=${token}` } : {});

export function view(server: FastifyInstance, token?: string) {
  return server.inject({ method: 'GET', url: URL_VIEW, headers: cookie(token) });
}

export function submit(server: FastifyInstance, token: string | undefined, payload: unknown) {
  return server.inject({
    method: 'POST',
    url: URL_SUBMIT,
    headers: { ...cookie(token), 'content-type': 'application/json' },
    payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

/** Attempt rows as the owner, RLS lifted (to count what really was stored). */
export function attemptRows(dbs: h.Dbs) {
  return h.unrestricted(
    dbs,
    ['placement_attempts'],
    (tx) => tx`select id, tenant_id, user_id, answers, score::float8 as score, level, idem_key,
                      created_at from placement_attempts order by created_at, id`,
  );
}

export async function auditRows(dbs: h.Dbs) {
  return h.unrestricted(
    dbs,
    ['audit_log'],
    (tx) => tx`select tenant_id, actor_id, action, target, meta from audit_log
               where action = 'placement.submit' order by id`,
  );
}
