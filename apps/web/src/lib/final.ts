import {
  type AdminFinal,
  adminFinalSchema,
  CERTIFICATE_KEY_RETIRED,
  CERTIFICATE_REVOKED,
  type Certificate,
  certificateSchema,
  FINAL_CERTIFIED,
  FINAL_EXPIRED,
  FINAL_NO_ATTEMPTS,
  FINAL_NOT_ELIGIBLE,
  FINAL_UNAVAILABLE,
  type FinalAttempt,
  type FinalResult,
  type FinalSubmit,
  type FinalView,
  finalAttemptSchema,
  finalResultSchema,
  finalViewSchema,
  revokeResultSchema,
} from '@beh/shared';
import { type ApiError, call, type FetchLike } from './api.ts';
import type { Outcome } from './auth.ts';
import { fill, formatDate as formatLocaleDate, messages } from './i18n.ts';
import { formatDate } from './placement.ts';

// T-19 / T-20 (FR-18, FR-19) browser side. The server grades and decides everything; this file
// only calls it, keeps the answer sheet and turns states and errors into text.

export const loadFinal = (fetchImpl?: FetchLike): Promise<Outcome<FinalView>> =>
  call('/learn/final', finalViewSchema, {}, fetchImpl);

export const startFinal = (fetchImpl?: FetchLike): Promise<Outcome<FinalAttempt>> =>
  call('/learn/final/start', finalAttemptSchema, { method: 'POST' }, fetchImpl);

export const sendFinal = (
  id: string,
  body: FinalSubmit,
  fetchImpl?: FetchLike,
): Promise<Outcome<FinalResult>> =>
  call(`/learn/final/${id}/submit`, finalResultSchema, { method: 'POST', body }, fetchImpl);

export const loadCertificate = (fetchImpl?: FetchLike): Promise<Outcome<Certificate>> =>
  call('/learn/certificate', certificateSchema, {}, fetchImpl);

export const loadAdminFinal = (userId: string, fetchImpl?: FetchLike) =>
  call(`/admin/users/${userId}/final`, adminFinalSchema, {}, fetchImpl);

export const resetFinal = (userId: string, fetchImpl?: FetchLike): Promise<Outcome<AdminFinal>> =>
  call(`/admin/users/${userId}/final-reset`, adminFinalSchema, { method: 'POST' }, fetchImpl);

export const revokeCertificate = (id: string, reason: string, fetchImpl?: FetchLike) =>
  call(
    `/admin/certificates/${id}/revoke`,
    revokeResultSchema,
    { method: 'POST', body: { reason } },
    fetchImpl,
  );

// ---- The sheet and the timer --------------------------------------------------------------------

/** The request body: only the answered questions (unanswered ones count as wrong). O(n). */
export function toFinalPayload(a: FinalAttempt, answers: readonly (number | null)[]): FinalSubmit {
  const out: FinalSubmit['answers'] = [];
  a.questions.forEach((q, i) => {
    const x = answers[i];
    if (x !== null && x !== undefined) out.push({ questionId: q.id, answerIndex: x });
  });
  return { answers: out };
}

/** Local deadline in ms: the server's deadline moved by the device's clock offset. O(1). */
export const localDeadline = (a: FinalAttempt, nowMs: number): number =>
  Date.parse(a.deadlineAt) + (nowMs - Date.parse(a.now));

/** 69.9 shows as «70%»: the server decides the pass on the unrounded score (FR-19). O(1). */
export const shownScore = (score: number): string => `${Math.round(score)}%`;

// ---- Texts -----------------------------------------------------------------------------------

const FINAL = messages(
  {
    units: 'أكمل {required} وحدات على الأقل لبدء التقييم الختامي (أكملت {completed}).',
    attempts: 'استنفدت المحاولات الثلاث. تواصل مع مسؤول التدريب في بنكك لإعادة تعيينها.',
    wait: 'يمكنك بدء المحاولة التالية بعد 24 ساعة من السابقة، أي في {at}.',
    certified: 'اجتزت التقييم الختامي وصدرت شهادتك.',
    notEligible: 'لم تكمل الوحدات المطلوبة بعد.',
    noAttempts: 'استنفدت المحاولات الثلاث.',
    alreadyCertified: 'صدرت شهادتك بالفعل.',
    unavailable: 'التقييم الختامي غير متاح حاليًا. حاول لاحقًا.',
    expired: 'انتهى وقت المحاولة ولم تُحتسب الإجابات.',
    revoked: 'الشهادة ملغاة بالفعل.',
    keyRetired: 'رابط التحقق من الشهادة غير متاح حاليًا. تواصل مع مسؤول التدريب في بنكك.',
    conflict: 'تعذّر تنفيذ الطلب.',
    limited: 'لم تمضِ 24 ساعة على المحاولة السابقة.',
    network: 'تعذّر الاتصال بالخادم. حاول مجددًا.',
    notFound: 'العنصر غير موجود.',
    invalid: 'البيانات غير صالحة.',
    server: 'حدث خطأ غير متوقع. حاول بعد قليل.',
    forbidden: 'لا تملك صلاحية هذا الإجراء.',
  },
  {
    units:
      'Complete at least {required} units to start the final assessment (you have completed {completed}).',
    attempts:
      'You have used all three attempts. Contact the training administrator at your bank to reset them.',
    wait: 'You can start the next attempt 24 hours after the previous one, at {at}.',
    certified: 'You passed the final assessment and your certificate has been issued.',
    notEligible: 'You have not completed the required units yet.',
    noAttempts: 'You have used all three attempts.',
    alreadyCertified: 'Your certificate has already been issued.',
    unavailable: 'The final assessment is not available right now. Try again later.',
    expired: 'The attempt time ran out and the answers were not counted.',
    revoked: 'The certificate is already revoked.',
    keyRetired:
      'The certificate verification link is not available right now. Contact the training administrator at your bank.',
    conflict: 'The request could not be completed.',
    limited: '24 hours have not passed since the previous attempt.',
    network: 'Could not reach the server. Try again.',
    notFound: 'The item was not found.',
    invalid: 'The data is not valid.',
    server: 'Something went wrong. Try again shortly.',
    forbidden: 'You do not have permission for this action.',
  },
);

/** Why the trainee cannot start now, in the current language; '' when they can. */
export function blockedText(v: FinalView): string {
  switch (v.blocked) {
    case 'units':
      return fill(FINAL.units, { required: v.requiredUnits, completed: v.completedUnits });
    case 'attempts':
      return FINAL.attempts;
    case 'wait':
      return fill(FINAL.wait, { at: formatDateTime(v.nextStartAt ?? '') });
    case 'certified':
      return FINAL.certified;
    default:
      return '';
  }
}

/** «1 ديسمبر 2026، 10:30» / «1 December 2026, 10:30» (Riyadh time, Western digits). O(1). */
export function formatDateTime(iso: string): string {
  return formatLocaleDate(new Date(iso), {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Riyadh',
  });
}

/** Problem type of a refused start, submission or admin action → its text key. */
const START_KEY: Readonly<Record<string, keyof typeof FINAL>> = {
  [FINAL_NOT_ELIGIBLE]: 'notEligible',
  [FINAL_NO_ATTEMPTS]: 'noAttempts',
  [FINAL_CERTIFIED]: 'alreadyCertified',
  [FINAL_UNAVAILABLE]: 'unavailable',
  [FINAL_EXPIRED]: 'expired',
  [CERTIFICATE_REVOKED]: 'revoked',
  [CERTIFICATE_KEY_RETIRED]: 'keyRetired',
};

/** The message for a refused start, submission or admin action. */
export function finalErrorText(error: ApiError): string {
  if (error.kind === 'conflict') return FINAL[START_KEY[error.type] ?? 'conflict'];
  if (error.kind === 'limited') return FINAL.limited;
  if (error.kind === 'network') return FINAL.network;
  if (error.kind === 'notFound') return FINAL.notFound;
  if (error.kind === 'invalid') return FINAL.invalid;
  if (error.kind === 'server') return FINAL.server;
  return FINAL.forbidden;
}

export { formatDate };
