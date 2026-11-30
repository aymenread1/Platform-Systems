import { type PhraseList, phraseListSchema } from '@beh/shared';
import { call, type FetchLike } from './api.ts';
import type { Outcome } from './auth.ts';

/** Pause after the last keystroke before the search is sent. */
export const SEARCH_DELAY_MS = 250;

/** GET /learn/phrases: the matches of `q` (the server cuts it to 100 characters), optionally of one unit. */
export function loadPhrases(
  q: string,
  unit: string,
  fetchImpl?: FetchLike,
): Promise<Outcome<PhraseList>> {
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (unit) params.set('unit', unit);
  const query = params.toString();
  return call(`/learn/phrases${query ? `?${query}` : ''}`, phraseListSchema, {}, fetchImpl);
}

/** The result count in Arabic with its grammatical number: 0, 1, 2, 3–10, 11+. O(1). */
export function countText(n: number): string {
  if (n === 0) return 'لا توجد عبارات مطابقة';
  if (n === 1) return 'عبارة واحدة';
  if (n === 2) return 'عبارتان';
  return n <= 10 ? `${n} عبارات` : `${n} عبارة`;
}

export type CopyOutcome = 'copied' | 'unavailable' | 'failed';

interface ClipboardHost {
  clipboard?: { writeText(text: string): Promise<void> };
}

/**
 * Copies `text` with navigator.clipboard. 'unavailable' when the browser has no clipboard API (or
 * the page is not a secure context), 'failed' when it refuses (permission), so the view can say
 * which; never throws.
 */
export async function copyText(nav: ClipboardHost, text: string): Promise<CopyOutcome> {
  if (!nav.clipboard) return 'unavailable';
  try {
    await nav.clipboard.writeText(text);
    return 'copied';
  } catch {
    return 'failed';
  }
}

export const COPY_TEXT: Readonly<Record<CopyOutcome, string>> = {
  copied: 'تم نسخ العبارة.',
  unavailable: 'النسخ غير متاح في هذا المتصفح. حدّد العبارة وانسخها يدويًا.',
  failed: 'تعذّر النسخ. حدّد العبارة وانسخها يدويًا.',
};
