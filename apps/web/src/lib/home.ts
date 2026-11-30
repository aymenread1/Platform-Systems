import { type Home, homeSchema } from '@beh/shared';
import { call, type FetchLike } from './api.ts';
import type { Outcome } from './auth.ts';

/** GET /learn/home: level, completion, next step and phrase of the day of the signed-in trainee. */
export const loadHome = (fetchImpl?: FetchLike): Promise<Outcome<Home>> =>
  call('/learn/home', homeSchema, {}, fetchImpl);

export interface StepView {
  text: string;
  /** English title shown beside the text (a unit), empty otherwise. */
  en: string;
  button: string;
  /** Hash route of the tab the button opens. */
  href: string;
}

/** What the «الخطوة التالية» card says for the server's decision. O(1). */
export function stepView(next: Home['next']): StepView {
  switch (next.kind) {
    case 'placement':
      return {
        text: 'ابدأ باختبار تحديد المستوى لنقترح عليك الوحدات المناسبة.',
        en: '',
        button: 'تحديد المستوى',
        href: '#/placement',
      };
    case 'unit':
      return {
        text: `الوحدة ${next.position}:`,
        en: next.title_en,
        button: 'تابع التعلم',
        href: '#/units',
      };
    case 'simulator':
      return {
        text: 'أكملت كل الوحدات. جرّب محاكي الكاونتر لتطبّق ما تعلّمته.',
        en: '',
        button: 'افتح المحاكي',
        href: '#/sim',
      };
  }
}

/** Summary under the completion ring. O(1). */
export const completionText = (c: Home['completion']): string =>
  `وحدات مكتملة: ${c.done} من ${c.total}`;
