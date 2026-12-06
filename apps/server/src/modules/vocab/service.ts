import {
  type CardState,
  parseContentBody,
  pickNext,
  type VocabRateResult,
  type VocabView,
} from '@beh/shared';
import type { TransactionSql } from 'postgres';
import * as repo from './repo.ts';

/**
 * GET: every published term with the trainee's box (0 when never rated) and the next card.
 * O(t + b): one pass over the terms with the boxes in a map, then pickNext's single pass.
 */
export async function view(tx: TransactionSql, userId: string): Promise<VocabView> {
  const boxes = new Map((await repo.boxesOf(tx, userId)).map((b) => [b.term_id, b]));
  const states: CardState[] = [];
  const cards = (await repo.publishedTerms(tx)).map((t) => {
    const b = boxes.get(t.id);
    const box = b?.box ?? 0;
    states.push({
      id: t.id,
      box,
      reviewedAt: b ? b.reviewed_at.getTime() : null,
      position: t.position,
    });
    return { id: t.id, position: t.position, ...parseContentBody('term', t.body), box };
  });
  return { cards, next: pickNext(states) };
}

/**
 * PUT: rates one published term (undefined for an unknown or draft term) and returns its new box
 * and the next card, which is never the term just rated while another exists. O(t + b).
 */
export async function rate(
  tx: TransactionSql,
  who: { tenantId: string; userId: string },
  termId: string,
  known: boolean,
  at: Date,
): Promise<VocabRateResult | undefined> {
  if (!(await repo.isPublishedTerm(tx, termId))) return undefined;
  const box = await repo.rate(tx, { ...who, termId, known, at });
  const { next } = await view(tx, who.userId);
  return { termId, box, next };
}
