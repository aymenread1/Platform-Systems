import {
  type Level,
  PLACEMENT_STALE,
  type PlacementPublicQuestion,
  type PlacementSubmit,
  type PlacementSubmitResponse,
  type PlacementView,
  placementSubmitResponseSchema,
  placementViewSchema,
} from '@beh/shared';
import { type ApiError, type FetchLike, request } from './api.ts';
import type { Outcome } from './auth.ts';
import { formatDate as formatLocaleDate, messages } from './i18n.ts';

/** GET /learn/placement, validated; a malformed answer counts as a server error. */
export async function loadPlacement(fetchImpl?: FetchLike): Promise<Outcome<PlacementView>> {
  const res = await request('/learn/placement', {}, fetchImpl);
  if (!res.ok) return res;
  const view = placementViewSchema.safeParse(res.data);
  return view.success ? { ok: true, value: view.data } : { ok: false, error: { kind: 'server' } };
}

/** POST /learn/placement/attempts. Retrying with the same idemKey never stores a second attempt. */
export async function sendPlacement(
  body: PlacementSubmit,
  fetchImpl?: FetchLike,
): Promise<Outcome<PlacementSubmitResponse>> {
  const res = await request('/learn/placement/attempts', { method: 'POST', body }, fetchImpl);
  if (!res.ok) return res;
  const out = placementSubmitResponseSchema.safeParse(res.data);
  return out.success ? { ok: true, value: out.data } : { ok: false, error: { kind: 'server' } };
}

// ---- The answer sheet (one question at a time, like the prototype) ------------------------------

export interface Sheet {
  idemKey: string;
  /** Chosen option per question, null while unanswered. */
  answers: Array<number | null>;
  /** The question shown; equal to answers.length on the review step. */
  index: number;
}

export const startSheet = (count: number, idemKey: string): Sheet => ({
  idemKey,
  answers: Array.from({ length: count }, () => null),
  index: 0,
});

/** Records the option for the shown question and moves to the next one (or the review). O(n). */
export function choose(sheet: Sheet, option: number): Sheet {
  if (sheet.index >= sheet.answers.length) return sheet;
  const answers = sheet.answers.slice();
  answers[sheet.index] = option;
  return { ...sheet, answers, index: sheet.index + 1 };
}

export const back = (sheet: Sheet): Sheet =>
  sheet.index === 0 ? sheet : { ...sheet, index: sheet.index - 1 };

export const answeredCount = (sheet: Sheet) => sheet.answers.filter((a) => a !== null).length;

/** The request body once every question is answered; null while any is missing. O(n). */
export function toPayload(
  questions: readonly PlacementPublicQuestion[],
  sheet: Sheet,
): PlacementSubmit | null {
  if (questions.length === 0 || questions.length !== sheet.answers.length) return null;
  const answers: PlacementSubmit['answers'] = [];
  for (const [i, q] of questions.entries()) {
    const a = sheet.answers[i];
    if (a === null || a === undefined) return null;
    answers.push({ questionId: q.id, version: q.version, answerIndex: a });
  }
  return { idemKey: sheet.idemKey, answers };
}

// ---- Texts ------------------------------------------------------------------------------------

export const LEVEL_TEXT = messages(
  {
    A2: 'ننصح بالالتحاق أولًا بمستوى مناسب من برنامج الإنجليزية العام، ثم الانضمام للبرنامج.',
    B1: 'مستوى مناسب للبرنامج. ركّز على الأرقام والعبارات الوظيفية في الوحدات 1–5.',
    B2: 'مستوى جيد. ركّز على المحادثات الصعبة والمراسلات والمنتجات.',
    C1: 'مستوى متقدم. ركّز على عرض المنتجات والتدريب الفردي.',
  } satisfies Record<Level, string>,
  {
    A2: 'We recommend first joining a suitable level of the general English programme, then this programme.',
    B1: 'A suitable level for the programme. Focus on numbers and functional phrases in units 1–5.',
    B2: 'A good level. Focus on difficult conversations, correspondence and products.',
    C1: 'An advanced level. Focus on presenting products and one-to-one coaching.',
  },
);

const ERR = messages(
  {
    stale: 'تم تحديث أسئلة الاختبار. أعد تحميله وأجب من جديد.',
    conflict: 'تعذّر حفظ الإجابات. أعد تحميل الاختبار.',
    limited: 'لا يمكن إعادة الاختبار الآن.',
    invalid: 'الإجابات غير مكتملة أو غير صالحة. أعد تحميل الاختبار.',
    network: 'تعذّر الاتصال بالخادم. إجاباتك محفوظة، أعد الإرسال.',
    other: 'حدث خطأ غير متوقع. أعد الإرسال بعد قليل.',
  },
  {
    stale: 'The test questions have been updated. Reload the test and answer again.',
    conflict: 'Your answers could not be saved. Reload the test.',
    limited: 'You cannot retake the test right now.',
    invalid: 'The answers are incomplete or invalid. Reload the test.',
    network: 'Could not reach the server. Your answers are kept; send them again.',
    other: 'Something went wrong. Send your answers again in a moment.',
  },
);

/** A date such as «31 ديسمبر 2026» or «31 December 2026» (Gregorian, Western digits). O(1). */
export function formatDate(iso: string): string {
  return formatLocaleDate(new Date(iso), {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Riyadh',
  });
}

/** What to tell the trainee after a failed submission, and whether to reload the test. */
export function submitError(error: ApiError): { text: string; reload: boolean } {
  switch (error.kind) {
    case 'conflict':
      return { text: error.type === PLACEMENT_STALE ? ERR.stale : ERR.conflict, reload: true };
    case 'limited':
      return { text: ERR.limited, reload: true };
    case 'invalid':
      return { text: ERR.invalid, reload: true };
    case 'network':
      return { text: ERR.network, reload: false };
    default:
      return { text: ERR.other, reload: false };
  }
}
