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

export const LEVEL_TEXT: Readonly<Record<Level, string>> = {
  A2: 'ننصح بالالتحاق أولًا بمستوى مناسب من برنامج الإنجليزية العام، ثم الانضمام للبرنامج.',
  B1: 'مستوى مناسب للبرنامج. ركّز على الأرقام والعبارات الوظيفية في الوحدات 1–5.',
  B2: 'مستوى جيد. ركّز على المحادثات الصعبة والمراسلات والمنتجات.',
  C1: 'مستوى متقدم. ركّز على عرض المنتجات والتدريب الفردي.',
};

/** A date such as «31 ديسمبر 2026» (Gregorian, Western digits). O(1). */
export function formatDate(iso: string): string {
  return new Intl.DateTimeFormat('ar-SA-u-ca-gregory-nu-latn', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Riyadh',
  }).format(new Date(iso));
}

/** What to tell the trainee after a failed submission, and whether to reload the test. */
export function submitError(error: ApiError): { text: string; reload: boolean } {
  switch (error.kind) {
    case 'conflict':
      if (error.type === PLACEMENT_STALE) {
        return { text: 'تم تحديث أسئلة الاختبار. أعد تحميله وأجب من جديد.', reload: true };
      }
      return { text: 'تعذّر حفظ الإجابات. أعد تحميل الاختبار.', reload: true };
    case 'limited':
      return { text: 'لا يمكن إعادة الاختبار الآن.', reload: true };
    case 'invalid':
      return { text: 'الإجابات غير مكتملة أو غير صالحة. أعد تحميل الاختبار.', reload: true };
    case 'network':
      return { text: 'تعذّر الاتصال بالخادم. إجاباتك محفوظة، أعد الإرسال.', reload: false };
    default:
      return { text: 'حدث خطأ غير متوقع. أعد الإرسال بعد قليل.', reload: false };
  }
}

// ---- Listening (speechSynthesis; the button is hidden where it is missing) ----------------------

interface SpeechWindow {
  speechSynthesis?: { cancel(): void; speak(u: unknown): void };
  SpeechSynthesisUtterance?: new (text: string) => { lang: string; rate: number };
}

export function canSpeak(win: SpeechWindow): boolean {
  return Boolean(win.speechSynthesis && win.SpeechSynthesisUtterance);
}

/** Reads `text` aloud in British English, as the prototype did. False when unavailable. */
export function speak(win: SpeechWindow, text: string): boolean {
  const synth = win.speechSynthesis;
  const Utterance = win.SpeechSynthesisUtterance;
  if (!synth || !Utterance) return false;
  synth.cancel();
  const u = new Utterance(text);
  u.lang = 'en-GB';
  u.rate = 0.92;
  synth.speak(u);
  return true;
}
