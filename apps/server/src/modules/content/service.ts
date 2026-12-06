import { randomUUID } from 'node:crypto';
import {
  CONTENT_INVALID,
  CONTENT_STATE,
  type ContentDetail,
  type ContentKind,
  type ContentList,
  type ContentListQuery,
  contentBodySchemas,
  contentDetailSchema,
  toPublic,
} from '@beh/shared';
import type { Sql } from 'postgres';
import { ConflictError } from '../../db/conflict.ts';
import * as repo from './repo.ts';

/**
 * A step option sent without an id gets a new UUID; options that have one keep it, so a new
 * version of a step keeps the ids of the options it carries over. O(options).
 */
export function withOptionIds(kind: ContentKind, body: repo.Body): repo.Body {
  if (kind !== 'step' || !Array.isArray(body.options)) return body;
  const options = body.options.map((o: unknown) =>
    o !== null && typeof o === 'object' && !('id' in o) ? { id: randomUUID(), ...o } : o,
  );
  return { ...body, options };
}

/** The body checked with the kind's shared schema (FR-21 limits and more); null when invalid. */
export function checkBody(kind: ContentKind, raw: repo.Body): repo.Body | null {
  const out = contentBodySchemas[kind].safeParse(withOptionIds(kind, raw));
  return out.success ? (out.data as repo.Body) : null;
}

/** The learner's view of a stored body; null when it no longer validates (never thrown). */
function previewOf(kind: ContentKind, body: unknown): repo.Body | null {
  const out = contentBodySchemas[kind].safeParse(body);
  return out.success ? (toPublic(kind, out.data as never) as repo.Body) : null;
}

/**
 * One item at `version` (default: the newest), its version history and the learner preview;
 * undefined for an unknown id, another kind or an unknown version. O(v) for v versions.
 */
export async function detail(
  sql: Sql,
  a: repo.Actor,
  kind: ContentKind,
  id: string,
  version?: number,
): Promise<ContentDetail | undefined> {
  const rows = await repo.versions(sql, a, id);
  const head = rows[0];
  const row = version === undefined ? head : rows.find((r) => r.version === version);
  if (!head || !row || head.kind !== kind) return undefined;
  return contentDetailSchema.parse({
    id,
    kind,
    parentId: head.parent_id,
    position: head.position,
    versions: rows.map((r) => ({
      version: r.version,
      status: r.status,
      createdAt: r.created_at.toISOString(),
      publishedAt: r.published_at?.toISOString() ?? null,
    })),
    version: row.version,
    status: row.status,
    body: row.body,
    preview: previewOf(kind, row.body),
  });
}

/**
 * Publishes draft `version` of the item: refused unless it is the draft and its stored body passes
 * the shared schema (a published body always validates, so no learner GET can break on it). The
 * database then checks that the body is still the one validated here (CONTENT_STALE), the parent,
 * the caps, and archives the previous published version. Undefined for an unknown item/version.
 */
export async function publish(
  sql: Sql,
  a: repo.Actor,
  id: string,
  version: number,
): Promise<ContentDetail | undefined> {
  const rows = await repo.versions(sql, a, id);
  const row = rows.find((r) => r.version === version);
  if (!row) return undefined;
  if (row.status !== 'draft') throw new ConflictError(CONTENT_STATE);
  const body = row.body as repo.Body;
  if (!contentBodySchemas[row.kind].safeParse(body).success) {
    throw new ConflictError(CONTENT_INVALID);
  }
  if ((await repo.publish(sql, a, row.kind, id, version, body)) === null) return undefined;
  return detail(sql, a, row.kind, id, version);
}

/** One page of the kind's items. */
export async function list(
  sql: Sql,
  a: repo.Actor,
  kind: ContentKind,
  q: ContentListQuery,
): Promise<ContentList> {
  const rows = await repo.list(sql, a, kind, q);
  return {
    total: rows[0]?.total ?? 0,
    items: rows.map((r) => ({
      id: r.id,
      parentId: r.parent_id,
      position: r.position,
      latestVersion: r.latest_version,
      latestStatus: r.latest_status,
      publishedVersion: r.published_version,
      label: r.label,
    })),
  };
}
