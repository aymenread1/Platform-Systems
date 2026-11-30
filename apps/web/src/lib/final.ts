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
import { formatDate } from './placement.ts';

// T-19 / T-20 (FR-18, FR-19) browser side. The server grades and decides everything; this file
// only calls it, keeps the answer sheet and turns states and errors into Arabic text.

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

/** Why the trainee cannot start now, in Arabic; '' when they can. */
export function blockedText(v: FinalView): string {
  switch (v.blocked) {
    case 'units':
      return `أكمل ${v.requiredUnits} وحدات على الأقل لبدء التقييم الختامي (أكملت ${v.completedUnits}).`;
    case 'attempts':
      return 'استنفدت المحاولات الثلاث. تواصل مع مسؤول التدريب في بنكك لإعادة تعيينها.';
    case 'wait':
      return `يمكنك بدء المحاولة التالية بعد 24 ساعة من السابقة، أي في ${formatDateTime(v.nextStartAt ?? '')}.`;
    case 'certified':
      return 'اجتزت التقييم الختامي وصدرت شهادتك.';
    default:
      return '';
  }
}

/** «1 ديسمبر 2026، 10:30» (Riyadh time, Western digits). O(1). */
export function formatDateTime(iso: string): string {
  return new Intl.DateTimeFormat('ar-SA-u-ca-gregory-nu-latn', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Riyadh',
  }).format(new Date(iso));
}

const START_TEXT: Readonly<Record<string, string>> = {
  [FINAL_NOT_ELIGIBLE]: 'لم تكمل الوحدات المطلوبة بعد.',
  [FINAL_NO_ATTEMPTS]: 'استنفدت المحاولات الثلاث.',
  [FINAL_CERTIFIED]: 'صدرت شهادتك بالفعل.',
  [FINAL_UNAVAILABLE]: 'التقييم الختامي غير متاح حاليًا. حاول لاحقًا.',
  [FINAL_EXPIRED]: 'انتهى وقت المحاولة ولم تُحتسب الإجابات.',
  [CERTIFICATE_REVOKED]: 'الشهادة ملغاة بالفعل.',
  [CERTIFICATE_KEY_RETIRED]:
    'رابط التحقق من الشهادة غير متاح حاليًا. تواصل مع مسؤول التدريب في بنكك.',
};

/** The message for a refused start, submission or admin action. */
export function finalErrorText(error: ApiError): string {
  if (error.kind === 'conflict') return START_TEXT[error.type] ?? 'تعذّر تنفيذ الطلب.';
  if (error.kind === 'limited') return 'لم تمضِ 24 ساعة على المحاولة السابقة.';
  if (error.kind === 'network') return 'تعذّر الاتصال بالخادم. حاول مجددًا.';
  if (error.kind === 'notFound') return 'العنصر غير موجود.';
  if (error.kind === 'invalid') return 'البيانات غير صالحة.';
  if (error.kind === 'server') return 'حدث خطأ غير متوقع. حاول بعد قليل.';
  return 'لا تملك صلاحية هذا الإجراء.';
}

export { formatDate };
