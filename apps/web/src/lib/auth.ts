import {
  type MeResponse,
  meResponseSchema,
  PRIVACY_VERSION,
  sessionResponseSchema,
} from '@beh/shared';
import { type ApiError, clearPrefetched, type FetchLike, request } from './api.ts';
import { formatClock } from './countdown.ts';
import { fill, messages } from './i18n.ts';

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: ApiError };

const done = <T>(value: T): Outcome<T> => ({ ok: true, value });

/**
 * GET /me, validated with the shared schema; a malformed answer counts as a server error.
 * `session: false` on first load, where a 401 just means "not signed in yet".
 */
export async function fetchMe(session = true, fetchImpl?: FetchLike): Promise<Outcome<MeResponse>> {
  const res = await request('/me', { session }, fetchImpl);
  if (!res.ok) return res;
  const me = meResponseSchema.safeParse(res.data);
  return me.success ? done(me.data) : { ok: false, error: { kind: 'server' } };
}

/**
 * GET /session, the app's first call: the signed-in user, or null when signed out (a 200, so the
 * sign-in page logs no failed request). Same schema as /me.
 */
export async function fetchSession(fetchImpl?: FetchLike): Promise<Outcome<MeResponse | null>> {
  const res = await request('/session', { session: false }, fetchImpl);
  if (!res.ok) return res;
  const body = sessionResponseSchema.safeParse(res.data);
  return body.success ? done(body.data.me) : { ok: false, error: { kind: 'server' } };
}

/** POST /auth/otp/request — 202 whether or not the email is registered (FR-01). */
export async function requestCode(email: string, fetchImpl?: FetchLike): Promise<Outcome<null>> {
  const res = await request(
    '/auth/otp/request',
    { method: 'POST', body: { email }, session: false },
    fetchImpl,
  );
  return res.ok ? done(null) : res;
}

/** POST /auth/otp/verify — sets the session cookie on success. */
export async function verifyCode(
  email: string,
  code: string,
  fetchImpl?: FetchLike,
): Promise<Outcome<null>> {
  const res = await request(
    '/auth/otp/verify',
    { method: 'POST', body: { email, code }, session: false },
    fetchImpl,
  );
  // A new session (maybe another user): nothing prefetched for the previous one is reused.
  if (res.ok) clearPrefetched();
  return res.ok ? done(null) : res;
}

export async function ackPrivacy(fetchImpl?: FetchLike): Promise<Outcome<null>> {
  const body = { version: PRIVACY_VERSION };
  const res = await request('/me/privacy-ack', { method: 'POST', body }, fetchImpl);
  return res.ok ? done(null) : res;
}

export async function signOut(fetchImpl?: FetchLike): Promise<Outcome<null>> {
  clearPrefetched();
  const res = await request('/auth/logout', { method: 'POST' }, fetchImpl);
  return res.ok ? done(null) : res;
}

export const TEXT = messages(
  {
    wrongCode: 'الرمز غير صحيح أو انتهت صلاحيته. تحقّق منه أو اطلب رمزًا جديدًا.',
    network: 'تعذّر الاتصال بالخادم. تحقّق من اتصالك وحاول مجددًا.',
    server: 'حدث خطأ غير متوقع. حاول مجددًا بعد قليل.',
    invalid: 'تحقّق من البيانات المدخلة وحاول مجددًا.',
    expired: 'انتهت جلستك. سجّل الدخول مجددًا.',
    forbidden: 'ليست لديك صلاحية لهذا الإجراء.',
    limited: 'محاولات كثيرة. حاول مجددًا بعد {time}.',
  },
  {
    wrongCode: 'The code is wrong or has expired. Check it or request a new code.',
    network: 'Could not reach the server. Check your connection and try again.',
    server: 'Something went wrong. Please try again shortly.',
    invalid: 'Check the data you entered and try again.',
    expired: 'Your session has ended. Please sign in again.',
    forbidden: 'You do not have permission for this action.',
    limited: 'Too many attempts. Try again in {time}.',
  },
);

/** Message (current language) for an API error; `limited` shows the wait as m:ss. O(1). */
export function errorText(error: ApiError): string {
  switch (error.kind) {
    case 'limited':
      return fill(TEXT.limited, { time: formatClock(error.retryAfter) });
    case 'unauthorized':
      return TEXT.wrongCode;
    case 'network':
      return TEXT.network;
    case 'invalid':
      return TEXT.invalid;
    case 'forbidden':
    case 'privacy':
    case 'notFound':
      return TEXT.forbidden;
    default:
      return TEXT.server;
  }
}

/**
 * FR-02: the sign-in notice a 401 leads to, or null to keep the current one. A request still in
 * flight when the user signed out answers 401 after the sign-out: the sign-in page already shows
 * «signed out», which must not turn into «expired». In every other phase the session really
 * ended. O(1).
 */
export function noticeOnUnauthorized(
  phase: 'loading' | 'offline' | 'signin' | 'privacy' | 'shell',
): string | null {
  return phase === 'signin' ? null : TEXT.expired;
}
