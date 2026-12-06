import { z } from 'zod';
import { termSchema } from './content.ts';

/**
 * T-10 / FR-10: vocabulary cards with a per-trainee box kept on the server, so every device of the
 * trainee sees the same boxes. «أعرفها» → min(box + 1, 3), «لا أعرفها» → 0.
 */
export const VOCAB_MAX_BOX = 3;

/** The box after one rating. Throws RangeError for a box outside the integers 0–3. O(1). */
export function nextBox(box: number, known: boolean): number {
  if (!Number.isInteger(box) || box < 0 || box > VOCAB_MAX_BOX) {
    throw new RangeError('box must be an integer in [0, 3]');
  }
  return known ? Math.min(box + 1, VOCAB_MAX_BOX) : 0;
}

export interface CardState {
  id: string;
  box: number;
  /** Time of the last rating in ms, null when never rated. */
  reviewedAt: number | null;
  position: number;
}

/** Whether `a` should come before `b`: lower box, then least recently reviewed, then position. */
function before(a: CardState, b: CardState): boolean {
  if (a.box !== b.box) return a.box < b.box;
  const ra = a.reviewedAt ?? Number.NEGATIVE_INFINITY;
  const rb = b.reviewedAt ?? Number.NEGATIVE_INFINITY;
  if (ra !== rb) return ra < rb;
  return a.position < b.position || (a.position === b.position && a.id < b.id);
}

/**
 * The next card to show (FR-10 «تفضّل الصندوق الأقل», like the prototype). The prototype sorted
 * by box plus a random jitter and skipped the card just shown; this is the deterministic version:
 * the lowest box first, ties broken by the least recently reviewed (never-rated cards first) and
 * then course position, and the card rated last is skipped while any other card exists. One pass:
 * O(n). Null for an empty deck.
 */
export function pickNext(cards: readonly CardState[]): string | null {
  let last: CardState | undefined;
  for (const c of cards) {
    if (c.reviewedAt !== null && (!last || (last.reviewedAt as number) < c.reviewedAt)) last = c;
  }
  let best: CardState | undefined;
  for (const c of cards) {
    if (cards.length > 1 && c === last) continue;
    if (!best || before(c, best)) best = c;
  }
  return best?.id ?? null;
}

// ---- API shapes ---------------------------------------------------------------------------------

/** PUT /api/v1/learn/vocab/:termId body. */
export const vocabRateSchema = z.strictObject({ known: z.boolean() });
export type VocabRate = z.infer<typeof vocabRateSchema>;

const boxSchema = z.int().min(0).max(VOCAB_MAX_BOX);

export const vocabCardSchema = z.strictObject({
  id: z.uuid(),
  position: z.int().min(1),
  ...termSchema.shape,
  box: boxSchema,
});
export type VocabCard = z.infer<typeof vocabCardSchema>;

/** GET /api/v1/learn/vocab: every published term with the trainee's box, and the next card. */
export const vocabViewSchema = z.strictObject({
  cards: z.array(vocabCardSchema),
  next: z.uuid().nullable(),
});
export type VocabView = z.infer<typeof vocabViewSchema>;

/** PUT answer: the term's new box and the card to show next. */
export const vocabRateResultSchema = z.strictObject({
  termId: z.uuid(),
  box: boxSchema,
  next: z.uuid().nullable(),
});
export type VocabRateResult = z.infer<typeof vocabRateResultSchema>;
