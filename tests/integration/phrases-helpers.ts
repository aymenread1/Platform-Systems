// T-12 / FR-12, FR-14: shared fixtures of the phrase-bank and home integration tests — API calls,
// the published phrases read as the owner, and owner-side content edits with their cleanup.
import { randomUUID } from 'node:crypto';
import type { PhraseList } from '@beh/shared';
import { phraseListSchema } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import type * as h from './helpers.ts';
import { cookie } from './placement-helpers.ts';

export const URL_PHRASES = '/api/v1/learn/phrases';
export const URL_HOME = '/api/v1/learn/home';

export function phrases(server: FastifyInstance, token: string | undefined, query = '') {
  return server.inject({
    method: 'GET',
    url: `${URL_PHRASES}${query}`,
    headers: cookie(token),
  });
}

export const search = (server: FastifyInstance, token: string, params: Record<string, string>) =>
  phrases(server, token, `?${new URLSearchParams(params)}`);

export async function parsed(
  server: FastifyInstance,
  token: string,
  params: Record<string, string>,
): Promise<PhraseList> {
  const res = await search(server, token, params);
  if (res.statusCode !== 200) throw new Error(`GET phrases ${JSON.stringify(params)}: ${res.body}`);
  return phraseListSchema.parse(res.json());
}

export function home(server: FastifyInstance, token?: string) {
  return server.inject({ method: 'GET', url: URL_HOME, headers: cookie(token) });
}

export interface SeedPhrase {
  id: string;
  unitId: string;
  en: string;
  ar: string;
}

/** The published phrases of published units in course order (owner connection). */
export async function seededPhrases({ owner }: h.Dbs): Promise<SeedPhrase[]> {
  const rows = await owner`
    select p.id, p.parent_id, p.body from content_published p
    join content_published u on u.id = p.parent_id and u.kind = 'unit'
    where p.kind = 'phrase' order by u.position, u.id, p.position, p.id`;
  return rows.map((r) => ({
    id: String(r.id),
    unitId: String(r.parent_id),
    en: String(r.body.en),
    ar: String(r.body.ar),
  }));
}

/** Runs `fn` with the content guards off (owner only), to undo a test's content edit. */
export async function cleanContent(dbs: h.Dbs, itemIds: string[]): Promise<void> {
  await dbs.owner.begin(async (tx) => {
    await tx`alter table content_versions disable trigger content_versions_guard`;
    await tx`delete from content_versions where item_id = any(${itemIds}::uuid[])`;
    await tx`delete from content_items where id = any(${itemIds}::uuid[])`;
    await tx`alter table content_versions enable trigger content_versions_guard`;
  });
}

/** Adds one phrase of `unitId` at the end of the unit, published; returns its id. */
export async function addPhrase(
  { owner }: h.Dbs,
  unitId: string,
  body: { en: string; ar: string },
  status: 'published' | 'draft' = 'published',
): Promise<string> {
  const id = randomUUID();
  await owner`insert into content_items (id, kind, parent_id, position)
              values (${id}, 'phrase', ${unitId}, 9000)`;
  await owner`insert into content_versions (item_id, version, status, body)
              values (${id}, 1, ${status}, ${owner.json(body)})`;
  return id;
}

/** Adds a unit that has only a draft version; returns its id. */
export async function addDraftUnit({ owner }: h.Dbs): Promise<string> {
  const id = randomUUID();
  const body = { title_en: 'Draft unit', title_ar: 'وحدة مسودة', objectives_ar: 'أهداف' };
  await owner`insert into content_items (id, kind, parent_id, position)
              values (${id}, 'unit', null, 9000)`;
  await owner`insert into content_versions (item_id, version, status, body)
              values (${id}, 1, 'draft', ${owner.json(body)})`;
  return id;
}
