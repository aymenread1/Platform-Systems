import { emailSchema, otpCodeSchema } from '@beh/shared';

export type Checked = { ok: true; value: string } | { ok: false; message: string };

export const MSG = {
  emailEmpty: 'أدخل بريدك الإلكتروني.',
  emailInvalid: 'أدخل بريدًا إلكترونيًا صحيحًا، مثل name@bank.sa.',
  codeEmpty: 'أدخل الرمز المرسل إلى بريدك.',
  codeInvalid: 'الرمز 6 أرقام بالضبط.',
} as const;

/** Arabic-Indic (٠–٩) and Persian (۰–۹) digits → ASCII, so a code typed on an Arabic keyboard works. */
export function toAsciiDigits(s: string): string {
  return s.replace(/[٠-٩۰-۹]/g, (d) => String(d.charCodeAt(0) & 0xf));
}

/** FR-01 email, checked with the server's own schema (trimmed, lowercased). O(n). */
export function checkEmail(raw: string): Checked {
  const value = raw.trim();
  if (value === '') return { ok: false, message: MSG.emailEmpty };
  const parsed = emailSchema.safeParse(value);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, message: MSG.emailInvalid };
}

/** FR-01 code: six digits once spaces are dropped and Arabic digits converted. O(n). */
export function checkCode(raw: string): Checked {
  const value = toAsciiDigits(raw.replace(/\s+/g, ''));
  if (value === '') return { ok: false, message: MSG.codeEmpty };
  return otpCodeSchema.safeParse(value).success
    ? { ok: true, value }
    : { ok: false, message: MSG.codeInvalid };
}
