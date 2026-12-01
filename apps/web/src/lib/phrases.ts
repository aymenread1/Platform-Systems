import { type PhraseList, phraseListSchema } from '@beh/shared';
import { call, type FetchLike } from './api.ts';
import type { Outcome } from './auth.ts';
import { fill, messages } from './i18n.ts';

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

const COUNT = messages(
  {
    none: 'لا توجد عبارات مطابقة',
    one: 'عبارة واحدة',
    two: 'عبارتان',
    few: '{n} عبارات',
    many: '{n} عبارة',
  },
  {
    none: 'No matching phrases',
    one: '1 phrase',
    two: '2 phrases',
    few: '{n} phrases',
    many: '{n} phrases',
  },
);

/** The result count with its grammatical number (Arabic: 0, 1, 2, 3–10, 11+). O(1). */
export function countText(n: number): string {
  if (n === 0) return COUNT.none;
  if (n === 1) return COUNT.one;
  if (n === 2) return COUNT.two;
  return fill(n <= 10 ? COUNT.few : COUNT.many, { n });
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

export const COPY_TEXT = messages(
  {
    copied: 'تم نسخ العبارة.',
    unavailable: 'النسخ غير متاح في هذا المتصفح. حدّد العبارة وانسخها يدويًا.',
    failed: 'تعذّر النسخ. حدّد العبارة وانسخها يدويًا.',
  } satisfies Record<CopyOutcome, string>,
  {
    copied: 'Phrase copied.',
    unavailable:
      'Copying is not available in this browser. Select the phrase and copy it manually.',
    failed: 'Could not copy. Select the phrase and copy it manually.',
  },
);
