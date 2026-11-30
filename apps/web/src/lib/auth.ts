import { type MeResponse, meResponseSchema, PRIVACY_VERSION } from '@beh/shared';
import { type ApiError, type FetchLike, request } from './api.ts';
import { formatClock } from './countdown.ts';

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
  return res.ok ? done(null) : res;
}

export async function ackPrivacy(fetchImpl?: FetchLike): Promise<Outcome<null>> {
  const body = { version: PRIVACY_VERSION };
  const res = await request('/me/privacy-ack', { method: 'POST', body }, fetchImpl);
  return res.ok ? done(null) : res;
}

export async function signOut(fetchImpl?: FetchLike): Promise<Outcome<null>> {
  const res = await request('/auth/logout', { method: 'POST' }, fetchImpl);
  return res.ok ? done(null) : res;
}

export const TEXT = {
  wrongCode: 'الرمز غير صحيح أو انتهت صلاحيته. تحقّق منه أو اطلب رمزًا جديدًا.',
  network: 'تعذّر الاتصال بالخادم. تحقّق من اتصالك وحاول مجددًا.',
  server: 'حدث خطأ غير متوقع. حاول مجددًا بعد قليل.',
  invalid: 'تحقّق من البيانات المدخلة وحاول مجددًا.',
  expired: 'انتهت جلستك. سجّل الدخول مجددًا.',
  forbidden: 'ليست لديك صلاحية لهذا الإجراء.',
} as const;

/** Arabic message for an API error; `limited` shows the wait as m:ss. O(1). */
export function errorText(error: ApiError): string {
  switch (error.kind) {
    case 'limited':
      return `محاولات كثيرة. حاول مجددًا بعد ${formatClock(error.retryAfter)}.`;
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
