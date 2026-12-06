// T-07: one valid body per content kind, and builders for the FR-21 boundary cases.
import type { ContentKind } from '@beh/shared';

export const OPT_IDS = [
  '11111111-1111-5111-8111-111111111111',
  '22222222-2222-5222-8222-222222222222',
  '33333333-3333-5333-8333-333333333333',
  '44444444-4444-5444-8444-444444444444',
  '55555555-5555-5555-8555-555555555555',
  '66666666-6666-5666-8666-666666666666',
  '77777777-7777-5777-8777-777777777777',
];

export const s = (n: number) => 'x'.repeat(n);
export const opts = (n: number) => Array.from({ length: n }, (_, i) => `option ${i + 1}`);
export const stepOpts = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: OPT_IDS[i] ?? '',
    text: `reply ${i + 1}`,
    grade: i === 0 ? 2 : 0,
    feedback_ar: 'تعليق',
  }));

export const question = (over: Record<string, unknown> = {}) => ({
  text: 'Which greeting is the most professional?',
  options: opts(3),
  correct: 1,
  weight: 1,
  ...over,
});

export const VALID: Record<ContentKind, Record<string, unknown>> = {
  unit: { title_en: 'First Impressions', title_ar: 'الانطباع الأول', objectives_ar: 'الاستقبال' },
  phrase: { en: 'Good morning.', ar: 'صباح الخير.' },
  quiz_q: question(),
  placement_q: question({ weight: 2, listen: 'The minimum balance is 1,500 riyals.' }),
  final_q: question({ weight: 3, level: 'B2' }),
  scenario: { slug: 'fx', title_en: 'Currency exchange', title_ar: 'سائح يصرف عملة', level: 'B1' },
  step: { prompt: 'I would like to change dollars.', options: stepOpts(3) },
  term: { term: 'IBAN', ar: 'رقم الحساب المصرفي الدولي', definition: 'International number.' },
};

/** A required text field of each kind (used to build "missing" and "too long" cases). */
export const REQUIRED_TEXT: Record<ContentKind, string> = {
  unit: 'title_en',
  phrase: 'en',
  quiz_q: 'text',
  placement_q: 'text',
  final_q: 'text',
  scenario: 'title_en',
  step: 'prompt',
  term: 'term',
};

/** Equivalence classes of a body: valid, a required field missing, wrong type, not an object. */
export function variant(kind: ContentKind, cls: string): unknown {
  const b = { ...VALID[kind] };
  const field = REQUIRED_TEXT[kind];
  if (cls === 'missing') delete b[field];
  if (cls === 'wrong-type') b[field] = 42;
  if (cls === 'empty') b[field] = '';
  if (cls === 'not-object') return ['not', 'an', 'object'];
  return b;
}

/** FR-24: what the prototype holds, by kind (no final-exam questions exist there). */
export const EXPECTED: Record<ContentKind, number> = {
  unit: 10,
  phrase: 50,
  quiz_q: 30,
  placement_q: 12,
  final_q: 72,
  scenario: 4,
  step: 16,
  term: 30,
};
