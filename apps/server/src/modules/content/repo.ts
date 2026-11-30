import type { ContentKind, ContentStatus } from '@beh/shared';
import type { Sql } from 'postgres';

// T-23 / FR-21: every call goes through a SECURITY DEFINER function of 017_content_editor.sql,
// which checks the platform admin session itself, locks the item, applies the content rules and
// writes the audit row in the same transaction. beh_app has no other write path to content.
// Each `select f(...)` yields exactly one row (null when the function found no such item).

/** Who acts: the session id (checked by the database), the clock and the client address. */
export interface Actor {
  session: Buffer;
  now: Date;
  ip: string;
}

export type Body = Record<string, unknown>;
const json = (sql: Sql, body: Body) => sql.json(body as Parameters<Sql['json']>[0]);

/** A new draft item; null when the parent does not fit the kind. */
export async function create(
  sql: Sql,
  a: Actor,
  kind: ContentKind,
  parent: string | null,
  body: Body,
): Promise<string | null> {
  const [row] = await sql<Array<{ id: string | null }>>`
    select platform_content_create(${a.session}, ${a.now}, ${a.ip}::inet, ${kind}, ${parent},
                                   ${json(sql, body)}) as id`;
  return (row as { id: string | null }).id;
}

/** Saves the draft body (or adds draft n+1); the version saved, null for an unknown item. */
export async function save(sql: Sql, a: Actor, kind: ContentKind, id: string, body: Body) {
  const [row] = await sql<Array<{ v: number | null }>>`
    select platform_content_save(${a.session}, ${a.now}, ${a.ip}::inet, ${kind}, ${id},
                                 ${json(sql, body)}) as v`;
  return (row as { v: number | null }).v;
}

export async function remove(sql: Sql, a: Actor, kind: ContentKind, id: string) {
  const [row] = await sql<Array<{ v: number | null }>>`
    select platform_content_delete(${a.session}, ${a.now}, ${a.ip}::inet, ${kind}, ${id}) as v`;
  return (row as { v: number | null }).v;
}

/** Publishes draft `version` if its stored body is still `body`; null for an unknown version. */
export async function publish(
  sql: Sql,
  a: Actor,
  kind: ContentKind,
  id: string,
  version: number,
  body: Body,
): Promise<number | null> {
  const [row] = await sql<Array<{ v: number | null }>>`
    select platform_content_publish(${a.session}, ${a.now}, ${a.ip}::inet, ${kind}, ${id},
                                    ${version}, ${json(sql, body)}) as v`;
  return (row as { v: number | null }).v;
}

export async function archive(sql: Sql, a: Actor, kind: ContentKind, id: string) {
  const [row] = await sql<Array<{ n: number | null }>>`
    select platform_content_archive(${a.session}, ${a.now}, ${a.ip}::inet, ${kind}, ${id}) as n`;
  return (row as { n: number | null }).n;
}

export async function reorder(
  sql: Sql,
  a: Actor,
  kind: ContentKind,
  parent: string | null,
  ids: string[],
): Promise<boolean> {
  const [row] = await sql<Array<{ ok: boolean }>>`
    select platform_content_reorder(${a.session}, ${a.now}, ${a.ip}::inet, ${kind}, ${parent},
                                    ${ids}::uuid[]) as ok`;
  return (row as { ok: boolean }).ok;
}

export interface ListRow {
  id: string;
  parent_id: string | null;
  position: number;
  latest_version: number;
  latest_status: ContentStatus;
  published_version: number | null;
  label: string;
  total: number;
}

export function list(
  sql: Sql,
  a: Actor,
  kind: ContentKind,
  q: { status?: ContentStatus; parent?: string; offset: number; limit: number },
): Promise<ListRow[]> {
  return sql<ListRow[]>`
    select * from platform_content_list(${a.session}, ${a.now}, ${kind}, ${q.status ?? null},
                                        ${q.parent ?? null}, ${q.offset}, ${q.limit})`;
}

export interface VersionRow {
  kind: ContentKind;
  parent_id: string | null;
  position: number;
  version: number;
  status: ContentStatus;
  body: unknown;
  created_at: Date;
  published_at: Date | null;
}

/** Every version of the item, newest first; empty for an unknown id. */
export function versions(sql: Sql, a: Actor, id: string): Promise<VersionRow[]> {
  return sql<VersionRow[]>`select * from platform_content_get(${a.session}, ${a.now}, ${id})`;
}
