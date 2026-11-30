// T-23 / FR-21: shared fixtures of the content editor tests — editor API calls (DELETE included),
// items built through the API, bulk published items written as the owner (to reach the caps
// fast), and the restore that puts the global content back to the FR-24 seed after each file.
import { randomUUID } from 'node:crypto';
import type { ContentDetail, ContentKind } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { contentId, readSeed } from '../../apps/server/src/db/content-seed.ts';
import { VALID } from '../unit/content-fixtures.ts';
import * as h from './helpers.ts';

export const BASE = '/api/v1/platform/content';
export const PUBLISH = `${BASE}/publish`;
export const urlKind = (kind: string) => `${BASE}/${kind}`;
export const urlItem = (kind: string, id: string) => `${BASE}/${kind}/${id}`;

export type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

/** One API call with the session cookie; string payloads are sent verbatim. */
export function call(
  server: FastifyInstance,
  method: Method,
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

/** An editor bound to one server and one session. */
export function editor(server: FastifyInstance, token: string) {
  const ok = async (method: Method, url: string, payload?: unknown): Promise<ContentDetail> => {
    const res = await call(server, method, url, token, payload);
    if (res.statusCode >= 300) throw new Error(`${method} ${url}: ${res.statusCode} ${res.body}`);
    return res.json() as ContentDetail;
  };
  return {
    call: (method: Method, url: string, payload?: unknown) =>
      call(server, method, url, token, payload),
    create: (kind: ContentKind, body: unknown = VALID[kind], parentId: string | null = null) =>
      ok('POST', urlKind(kind), { parentId, body }),
    save: (kind: ContentKind, id: string, body: unknown) => ok('PUT', urlItem(kind, id), { body }),
    publish: (id: string, version: number) => ok('POST', PUBLISH, { id, version }),
    archive: (kind: ContentKind, id: string) => ok('POST', `${urlItem(kind, id)}/archive`),
    get: (kind: ContentKind, id: string, version?: number) =>
      ok('GET', `${urlItem(kind, id)}${version ? `?version=${version}` : ''}`),
    /** Creates and publishes; returns the published detail. */
    async live(kind: ContentKind, body: unknown = VALID[kind], parentId: string | null = null) {
      const d = await this.create(kind, body, parentId);
      return this.publish(d.id, d.version);
    },
  };
}
export type Editor = ReturnType<typeof editor>;

/** A published unit with `quiz` published quiz questions (through the API). */
export async function liveUnit(ed: Editor, quiz = 1) {
  const unit = await ed.live('unit');
  const questions: ContentDetail[] = [];
  for (let i = 0; i < quiz; i++) questions.push(await ed.live('quiz_q', VALID.quiz_q, unit.id));
  return { unit, questions };
}

/** `n` published items of `kind` under `parent`, inserted as the owner (fast cap set-up). */
export async function bulkPublished(
  { owner }: h.Dbs,
  kind: ContentKind,
  parent: string | null,
  n: number,
): Promise<string[]> {
  const ids = Array.from({ length: n }, () => randomUUID());
  await owner.begin(async (tx) => {
    for (const id of ids) {
      await tx`insert into content_items (id, kind, parent_id, position)
               values (${id}, ${kind}, ${parent}, 5000)`;
      await tx`insert into content_versions (item_id, version, status, body)
               values (${id}, 1, 'published', ${tx.json(VALID[kind] as never)})`;
    }
  });
  return ids;
}

export const publishedCount = async ({ owner }: h.Dbs, kind: ContentKind, parent?: string) => {
  const [r] = await owner`select count(*)::int as n from content_published
                          where kind = ${kind} and parent_id is not distinct from ${parent ?? null}`;
  return Number(r?.n);
};

let seedIds: string[] | undefined;
let seedPositions: number[] = [];

/**
 * Puts the global content back to the FR-24 seed: every item a test added is removed and every
 * seeded item is back to its version 1, published, at its seed position. Owner only, with the 006 guard switched off
 * inside this one transaction (as the audit tests do). Call after h.reset (attempts gone).
 */
export async function restoreContent(dbs: h.Dbs): Promise<void> {
  if (!seedIds) {
    const items = await readSeed();
    seedIds = items.map((i) => contentId(i.key));
    seedPositions = items.map((i) => i.position);
  }
  await dbs.owner.begin(async (tx) => {
    await tx`alter table content_versions disable trigger content_versions_guard`;
    await tx`delete from content_versions
             where item_id <> all(${seedIds as string[]}::uuid[]) or version > 1`;
    await tx`update content_versions set status = 'published'
             where version = 1 and status <> 'published'`;
    await tx`delete from content_items where parent_id is not null
             and id <> all(${seedIds as string[]}::uuid[])`;
    await tx`delete from content_items where id <> all(${seedIds as string[]}::uuid[])`;
    await tx`update content_items c set position = s.position
             from unnest(${seedIds as string[]}::uuid[], ${seedPositions}::int[]) as s(id, position)
             where c.id = s.id and c.position <> s.position`;
    await tx`alter table content_versions enable trigger content_versions_guard`;
  });
}

/** Audit rows of the content editor, oldest first. */
export function auditRows(dbs: h.Dbs) {
  return h.unrestricted(
    dbs,
    ['audit_log'],
    (tx) => tx`select tenant_id, actor_id, action, target, meta from audit_log
               where action like 'content.%' order by id`,
  );
}

/** Versions of one item as stored (owner). */
export const storedVersions = ({ owner }: h.Dbs, id: string) =>
  owner`select version, status::text as status, body from content_versions
        where item_id = ${id} order by version`;
