import { type Home, homeSchema } from '@beh/shared';
import { call, type FetchLike } from './api.ts';
import type { Outcome } from './auth.ts';
import { fill, messages } from './i18n.ts';

const T = messages(
  {
    placementText: 'ابدأ باختبار تحديد المستوى لنقترح عليك الوحدات المناسبة.',
    placementButton: 'تحديد المستوى',
    unitText: 'الوحدة {n}:',
    unitButton: 'تابع التعلم',
    simulatorText: 'أكملت كل الوحدات. جرّب محاكي الكاونتر لتطبّق ما تعلّمته.',
    simulatorButton: 'افتح المحاكي',
    completion: 'وحدات مكتملة: {done} من {total}',
  },
  {
    placementText: 'Start with the placement test so we can suggest the right units for you.',
    placementButton: 'Placement test',
    unitText: 'Unit {n}:',
    unitButton: 'Continue learning',
    simulatorText:
      'You have completed every unit. Try the counter simulator to apply what you learned.',
    simulatorButton: 'Open the simulator',
    completion: 'Units completed: {done} of {total}',
  },
);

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
      return { text: T.placementText, en: '', button: T.placementButton, href: '#/placement' };
    case 'unit':
      return {
        text: fill(T.unitText, { n: next.position }),
        en: next.title_en,
        button: T.unitButton,
        href: '#/units',
      };
    case 'simulator':
      return { text: T.simulatorText, en: '', button: T.simulatorButton, href: '#/sim' };
  }
}

/** Summary under the completion ring. O(1). */
export const completionText = (c: Home['completion']): string =>
  fill(T.completion, { done: c.done, total: c.total });
