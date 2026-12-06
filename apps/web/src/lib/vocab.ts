import {
  type VocabCard,
  type VocabRateResult,
  type VocabView,
  vocabRateResultSchema,
  vocabViewSchema,
} from '@beh/shared';
import { call, type FetchLike } from './api.ts';
import type { Outcome } from './auth.ts';
import { messages } from './i18n.ts';

/** GET /learn/vocab: every term with the trainee's box and the card to show next. */
export const loadVocab = (fetchImpl?: FetchLike): Promise<Outcome<VocabView>> =>
  call('/learn/vocab', vocabViewSchema, {}, fetchImpl);

/** PUT /learn/vocab/:termId: «أعرفها» (known) or «لا أعرفها»; the server computes the box. */
export const rateTerm = (
  termId: string,
  known: boolean,
  fetchImpl?: FetchLike,
): Promise<Outcome<VocabRateResult>> =>
  call(
    `/learn/vocab/${encodeURIComponent(termId)}`,
    vocabRateResultSchema,
    { method: 'PUT', body: { known } },
    fetchImpl,
  );

const BOX = messages(
  { b0: 'للمراجعة', b1: 'قيد التعلم', b2: 'جيدة', b3: 'متقنة' },
  { b0: 'To review', b1: 'Learning', b2: 'Good', b3: 'Mastered' },
);
const BOX_KEYS = ['b0', 'b1', 'b2', 'b3'] as const;

/**
 * What each box means to the trainee (0 new or to review … 3 mastered). Each item is a getter,
 * so the array reads in the current language like a `messages` record.
 */
export const BOX_LABELS = Object.defineProperties(
  [] as string[],
  Object.fromEntries(BOX_KEYS.map((key, i) => [i, { enumerable: true, get: () => BOX[key] }])),
) as unknown as readonly [string, string, string, string];

/** Cards per box 0–3. O(n). */
export function boxCounts(cards: readonly VocabCard[]): [number, number, number, number] {
  const out: [number, number, number, number] = [0, 0, 0, 0];
  for (const c of cards) out[c.box as 0 | 1 | 2 | 3]++;
  return out;
}

/** Terms the trainee knows well (box 2 or 3), as the prototype counted them. O(n). */
export const masteredCount = (cards: readonly VocabCard[]) =>
  cards.filter((c) => c.box >= 2).length;

/** The card to show and its 1-based place in the deck; null for an empty deck. O(n). */
export function currentCard(view: VocabView): { card: VocabCard; place: number } | null {
  const i = view.cards.findIndex((c) => c.id === view.next);
  const at = i === -1 ? 0 : i;
  const card = view.cards[at];
  return card ? { card, place: at + 1 } : null;
}

/** The view after a rating: the term's new box and the server's next card. O(n). */
export function applyRating(view: VocabView, r: VocabRateResult): VocabView {
  return {
    cards: view.cards.map((c) => (c.id === r.termId ? { ...c, box: r.box } : c)),
    next: r.next,
  };
}
