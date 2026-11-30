import type { TransactionSql } from 'postgres';

// Content is global (no tenant data); these queries run inside the caller's tenant transaction
// only because every request already runs in one.

export interface PhraseRow {
  id: string;
  parent_id: string;
  position: number;
  body: unknown;
}

/** The published phrases with their unit id. O(p). */
export function publishedPhrases(tx: TransactionSql): Promise<PhraseRow[]> {
  return tx<PhraseRow[]>`
    select id, parent_id, position, body from content_published where kind = 'phrase'`;
}

/**
 * A cheap fingerprint of the published units and phrases: how many, the sum of their versions and
 * the latest publish time. Publishing a new item or a new version of one changes the count, the
 * sum or the time; archiving one changes the count. One aggregate query, read before the data so
 * cached data is never older than its key.
 */
export async function contentStamp(tx: TransactionSql): Promise<string> {
  const [row] = await tx<Array<{ stamp: string }>>`
    select concat_ws(':', count(*), coalesce(sum(version), 0), max(published_at)::text) as stamp
    from content_released
    where status = 'published' and kind in ('unit', 'phrase')`;
  return (row as { stamp: string }).stamp;
}
