import { z } from 'zod';
import { uuidSchema } from './tenant.ts';

/**
 * T-12 / FR-12: phrase-bank search. The search text is cut to 100 characters (never rejected) and
 * normalised the same way as the phrases, so «TRANSFER» finds «transfer» and «إحالة» finds «احاله».
 */
export const PHRASE_QUERY_MAX = 100;

// Arabic harakat (U+064B–U+065F), the dagger alef (U+0670) and the tatweel (U+0640).
const MARKS = /[\u064B-\u065F\u0670\u0640]/g;
const HAMZA_ALEF = /[أإآٱ]/g;

/**
 * The comparison form of a text. In order: Unicode NFKC (so presentation forms and full-width
 * letters compare like plain ones) → lower case → tashkeel and tatweel removed → alef with hamza
 * or madda or wasla (أ إ آ ٱ) → ا, alef maqsura ى → ي, ta marbuta ة → ه → Arabic-Indic and
 * extended digits (٠–٩, ۰–۹) → 0–9 → runs of whitespace → one space, trimmed. O(n).
 */
export function normalizeSearch(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(MARKS, '')
    .replace(HAMZA_ALEF, 'ا')
    .replaceAll('ى', 'ي')
    .replaceAll('ة', 'ه')
    .replace(/[٠-٩۰-۹]/g, (d) => String(d.charCodeAt(0) & 0xf))
    .replace(/\s+/g, ' ')
    .trim();
}

/** The first 100 characters (code points, so an emoji is never cut in half). O(n). */
export function truncateQuery(q: string): string {
  const chars = Array.from(q);
  return chars.length <= PHRASE_QUERY_MAX ? q : chars.slice(0, PHRASE_QUERY_MAX).join('');
}

/** GET /api/v1/learn/phrases query: `q` is optional (empty = all), `unit` an optional unit id. */
export const phraseQuerySchema = z.strictObject({
  q: z.string().transform(truncateQuery).default(''),
  unit: uuidSchema.optional(),
});
export type PhraseQuery = z.infer<typeof phraseQuerySchema>;

export const phraseUnitSchema = z.strictObject({
  id: z.uuid(),
  title_en: z.string().min(1).max(120),
  title_ar: z.string().min(1).max(120),
});
export const phraseHitSchema = z.strictObject({
  id: z.uuid(),
  unitId: z.uuid(),
  en: z.string().min(1).max(300),
  ar: z.string().min(1).max(300),
});
export type PhraseHit = z.infer<typeof phraseHitSchema>;

/** The matching phrases in course order, and every published unit (for the filter). */
export const phraseListSchema = z.strictObject({
  units: z.array(phraseUnitSchema),
  phrases: z.array(phraseHitSchema).max(500),
});
export type PhraseList = z.infer<typeof phraseListSchema>;
