import type { TransactionSql } from 'postgres';

// Every function runs inside the caller's tenant transaction (inTenant): RLS limits boxes to the
// session's bank, and each query also filters by the session user. Terms are global content read
// through content_published (no drafts).

export interface TermRow {
  id: string;
  position: number;
  body: unknown;
}

/** The published glossary terms in course order. O(t log t). */
export function publishedTerms(tx: TransactionSql): Promise<TermRow[]> {
  return tx<TermRow[]>`
    select id, position, body from content_published
    where kind = 'term' order by position, id`;
}

/** Whether `termId` is a published term (not a draft, not another kind). */
export async function isPublishedTerm(tx: TransactionSql, termId: string): Promise<boolean> {
  const rows = await tx`select 1 from content_published where kind = 'term' and id = ${termId}`;
  return rows.length === 1;
}

export interface BoxRow {
  term_id: string;
  box: number;
  reviewed_at: Date;
}

export function boxesOf(tx: TransactionSql, userId: string): Promise<BoxRow[]> {
  return tx<BoxRow[]>`
    select term_id, box, reviewed_at from vocab_boxes where user_id = ${userId}`;
}

/**
 * One rating, computed by the database: a first rating inserts 1 (known) or 0; a later one sets
 * least(box + 1, 3) or 0 on the locked row, so concurrent ratings from two devices serialise and
 * none is lost. Returns the new box. O(log n).
 */
export async function rate(
  tx: TransactionSql,
  r: { tenantId: string; userId: string; termId: string; known: boolean; at: Date },
): Promise<number> {
  const rows = await tx<Array<{ box: number }>>`
    insert into vocab_boxes as v (tenant_id, user_id, term_id, box, reviewed_at)
    values (${r.tenantId}, ${r.userId}, ${r.termId}, case when ${r.known} then 1 else 0 end,
            ${r.at})
    on conflict (user_id, term_id) do update
      set box = case when ${r.known} then least(v.box + 1, 3) else 0 end,
          reviewed_at = excluded.reviewed_at
    returning box`;
  return (rows[0] as { box: number }).box;
}
