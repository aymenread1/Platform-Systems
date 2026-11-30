// T-10 / FR-10: shared fixtures of the vocabulary integration tests — the published terms, API
// calls and the stored rows.
import type { FastifyInstance } from 'fastify';
import * as h from './helpers.ts';
import { cookie } from './placement-helpers.ts';

export const URL_VIEW = '/api/v1/learn/vocab';
export const urlRate = (termId: string) => `/api/v1/learn/vocab/${termId}`;

/** The published term ids in course order (owner connection). */
export async function termIds({ owner }: h.Dbs): Promise<string[]> {
  const rows = await owner`select id from content_published where kind = 'term'
                           order by position, id`;
  return rows.map((r) => String(r.id));
}

export function view(server: FastifyInstance, token?: string) {
  return server.inject({ method: 'GET', url: URL_VIEW, headers: cookie(token) });
}

export function rate(
  server: FastifyInstance,
  token: string | undefined,
  termId: string,
  payload: unknown,
) {
  return server.inject({
    method: 'PUT',
    url: urlRate(termId),
    headers: { ...cookie(token), 'content-type': 'application/json' },
    payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

/** Box rows as the owner, RLS lifted (to see what really was stored). */
export function boxRows(dbs: h.Dbs) {
  return h.unrestricted(
    dbs,
    ['vocab_boxes'],
    (tx) => tx`select tenant_id, user_id, term_id, box, reviewed_at from vocab_boxes
               order by user_id, term_id`,
  );
}

/** The reference model of FR-10: known → min(box + 1, 3), unknown → 0, from box 0. */
export const modelBox = (answers: readonly boolean[]) =>
  answers.reduce((b, known) => (known ? Math.min(b + 1, 3) : 0), 0);
