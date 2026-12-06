import {
  QUIZ_STALE,
  type QuizPublicQuestion,
  type QuizResult,
  type QuizSubmit,
  quizResultSchema,
  type UnitDetail,
  type UnitList,
  unitDetailSchema,
  unitListSchema,
} from '@beh/shared';
import { type ApiError, call, type FetchLike } from './api.ts';
import type { Outcome } from './auth.ts';
import { fill, messages } from './i18n.ts';

/** GET /learn/units: the units with the trainee's progress. */
export const loadUnits = (fetchImpl?: FetchLike): Promise<Outcome<UnitList>> =>
  call('/learn/units', unitListSchema, {}, fetchImpl);

/** GET /learn/units/:id: one unit with phrases and its quiz (no answers). */
export const loadUnit = (id: string, fetchImpl?: FetchLike): Promise<Outcome<UnitDetail>> =>
  call(`/learn/units/${encodeURIComponent(id)}`, unitDetailSchema, {}, fetchImpl);

/** POST the quiz. Retrying with the same idemKey never stores a second attempt. */
export const sendQuiz = (
  unitId: string,
  body: QuizSubmit,
  fetchImpl?: FetchLike,
): Promise<Outcome<QuizResult>> =>
  call(
    `/learn/units/${encodeURIComponent(unitId)}/quiz-attempts`,
    quizResultSchema,
    { method: 'POST', body },
    fetchImpl,
  );

// ---- The quiz sheet (all questions on one card, like the prototype) ----------------------------

export type Answers = ReadonlyArray<number | null>;

export const emptyAnswers = (count: number): Answers => Array.from({ length: count }, () => null);

/** Sets the option of question `i`. O(n). */
export function pick(answers: Answers, i: number, option: number): Answers {
  if (i < 0 || i >= answers.length) return answers;
  const next = answers.slice();
  next[i] = option;
  return next;
}

/** The request body once every question is answered; null while any is missing. O(n). */
export function quizPayload(
  questions: readonly QuizPublicQuestion[],
  answers: Answers,
  idemKey: string,
): QuizSubmit | null {
  if (questions.length === 0 || questions.length !== answers.length) return null;
  const out: QuizSubmit['answers'] = [];
  for (const [i, q] of questions.entries()) {
    const a = answers[i];
    if (a === null || a === undefined) return null;
    out.push({ questionId: q.id, version: q.version, answerIndex: a });
  }
  return { idemKey, answers: out };
}

export type Mark = 'right' | 'wrong' | 'none';

/** How option `j` of a graded question is shown: the right one, the wrong choice, or neither. */
export function markOf(c: QuizResult['corrections'][number] | undefined, j: number): Mark {
  if (!c) return 'none';
  if (j === c.rightIndex) return 'right';
  return j === c.chosen ? 'wrong' : 'none';
}

/** «01» … «10»: the unit number as the prototype shows it. */
export const unitNumber = (position: number) => String(position).padStart(2, '0');

const T = messages(
  {
    score: '{right} من {total} إجابات صحيحة.',
    passed: '{score} أُضيفت الوحدة إلى المكتملة.',
    completed: '{score} الوحدة مكتملة من محاولة سابقة.',
    failed: '{score} راجع العبارات وأعد المحاولة.',
    stale: 'تم تحديث أسئلة الوحدة. أجب عن الاختبار من جديد.',
    conflict: 'تعذّر حفظ الإجابات. أعد تحميل الوحدة.',
    notFound: 'لم تعد هذه الوحدة متاحة.',
    invalid: 'الإجابات غير مكتملة أو غير صالحة. أعد تحميل الوحدة.',
    network: 'تعذّر الاتصال بالخادم. إجاباتك محفوظة، أعد الإرسال.',
    other: 'حدث خطأ غير متوقع. أعد الإرسال بعد قليل.',
  },
  {
    score: '{right} of {total} answers correct.',
    passed: '{score} The unit has been added to your completed units.',
    completed: '{score} The unit is already complete from an earlier attempt.',
    failed: '{score} Review the phrases and try again.',
    stale: 'The unit questions have been updated. Answer the quiz again.',
    conflict: 'Your answers could not be saved. Reload the unit.',
    notFound: 'This unit is no longer available.',
    invalid: 'The answers are incomplete or invalid. Reload the unit.',
    network: 'Could not reach the server. Your answers are kept; send them again.',
    other: 'Something went wrong. Send your answers again in a moment.',
  },
);

/** The feedback line after grading. */
export function resultText(r: QuizResult): string {
  const score = fill(T.score, { right: r.right, total: r.total });
  const line = r.passed ? T.passed : r.completed ? T.completed : T.failed;
  return fill(line, { score });
}

/** What to tell the trainee after a failed submission, and whether to reload the unit. */
export function quizError(error: ApiError): { text: string; reload: boolean } {
  switch (error.kind) {
    case 'conflict':
      return { text: error.type === QUIZ_STALE ? T.stale : T.conflict, reload: true };
    case 'notFound':
      return { text: T.notFound, reload: true };
    case 'invalid':
      return { text: T.invalid, reload: true };
    case 'network':
      return { text: T.network, reload: false };
    default:
      return { text: T.other, reload: false };
  }
}
