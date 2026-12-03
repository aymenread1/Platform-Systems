// T-07 / FR-24: idempotent import of the prototype's content (db/seed/content.json) as the owner.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { type ContentSeedItem, contentSeedItemSchema } from '@beh/shared';
import type { Sql } from 'postgres';

export const defaultSeedFile = fileURLToPath(
  new URL('../../../../db/seed/content.json', import.meta.url),
);
/** T-19: the final-assessment question bank (A-03), kept apart from the prototype extraction. */
export const defaultFinalFile = fileURLToPath(
  new URL('../../../../db/seed/final-questions.json', import.meta.url),
);

/** Fixed namespace of every content id; changing it would re-key all imported content. */
export const CONTENT_NAMESPACE = '3f6c2a8e-5b1d-4c7a-9e42-0d8b6f1a7c35';

/** RFC 4122 name-based UUID (version 5, SHA-1), so a key always maps to the same id. O(|name|). */
export function uuidV5(name: string, namespace = CONTENT_NAMESPACE): string {
  const ns = Buffer.from(namespace.replaceAll('-', ''), 'hex');
  const h = createHash('sha1').update(ns).update(name, 'utf8').digest().subarray(0, 16);
  h[6] = (h.readUInt8(6) & 0x0f) | 0x50; // version 5 (a SHA-1 digest always has 20 bytes)
  h[8] = (h.readUInt8(8) & 0x3f) | 0x80; // variant 10
  const x = h.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

export const contentId = (key: string) => uuidV5(`content:${key}`);

/** Validates every item, unique keys, and that each parent appears before its children. O(n). */
export function parseSeed(raw: unknown): ContentSeedItem[] {
  if (!Array.isArray(raw)) throw new Error('content seed must be an array');
  const seen = new Map<string, string>();
  return raw.map((entry, i) => {
    const item = contentSeedItemSchema.parse(entry);
    if (seen.has(item.key)) throw new Error(`duplicate content key ${item.key} at ${i}`);
    if (item.parent !== null && !seen.has(item.parent)) {
      throw new Error(`parent ${item.parent} of ${item.key} must come first`);
    }
    seen.set(item.key, item.kind);
    return item;
  });
}

/**
 * T-19: final questions are stored as {key, body}; each becomes a top-level final_q item keyed
 * `final_q:<key>` (so its id is stable), positioned in file order. O(n).
 */
export function finalSeedItems(raw: unknown): unknown[] {
  if (!Array.isArray(raw)) throw new Error('final question seed must be an array');
  return raw.map((entry: unknown, i) => {
    const e = (entry ?? {}) as { key?: unknown; body?: unknown };
    if (typeof e.key !== 'string') throw new Error(`final question ${i} has no key`);
    return {
      key: `final_q:${e.key}`,
      kind: 'final_q',
      parent: null,
      position: i + 1,
      body: e.body,
    };
  });
}

/** The prototype content followed by the final questions (pass null to leave those out). */
export async function readSeed(
  file = defaultSeedFile,
  finalFile: string | null = defaultFinalFile,
): Promise<ContentSeedItem[]> {
  const items = JSON.parse(await readFile(file, 'utf8')) as unknown[];
  const finals = finalFile ? finalSeedItems(JSON.parse(await readFile(finalFile, 'utf8'))) : [];
  return parseSeed([...items, ...finals]);
}

/**
 * Inserts each missing item with version 1 published, in one transaction. An item that already
 * exists is left alone (including later versions from the content editor), so running the seed
 * again changes nothing. O(n) statements. Returns how many items were new.
 */
export async function seedContent(owner: Sql, items: ContentSeedItem[]): Promise<number> {
  return (await owner.begin(async (tx) => {
    let added = 0;
    for (const it of items) {
      const id = contentId(it.key);
      const parent = it.parent === null ? null : contentId(it.parent);
      const rows = await tx`insert into content_items (id, kind, parent_id, position)
        values (${id}, ${it.kind}, ${parent}, ${it.position})
        on conflict (id) do nothing returning id`;
      if (rows.length === 0) continue;
      await tx`insert into content_versions (item_id, version, status, body)
        values (${id}, 1, 'published', ${tx.json(it.body as Parameters<typeof tx.json>[0])})`;
      added += 1;
    }
    return added;
  })) as number;
}
