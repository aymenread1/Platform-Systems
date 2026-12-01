import {
  BRANCH_NAME_TAKEN,
  EMAIL_TAKEN,
  IMPORT_EXPIRED,
  IMPORT_NOTHING,
  IMPORT_STALE,
  LAST_ADMIN,
  SEATS_BELOW_USAGE,
  SEATS_FULL,
  SLUG_TAKEN,
} from '@beh/shared';
import type { ApiError } from './api.ts';
import { errorText, TEXT } from './auth.ts';
import { messages } from './i18n.ts';

/** Field name → message; empty when the form is valid. */
export type FieldErrors = Readonly<Record<string, string>>;

/** A shared Zod schema seen only through safeParse, with the paths of its issues. */
export interface FormSchema<T> {
  safeParse(
    data: unknown,
  ):
    | { success: true; data: T }
    | { success: false; error: { issues: ReadonlyArray<{ path: readonly PropertyKey[] }> } };
}

export type Checked<T> = { ok: true; value: T } | { ok: false; errors: FieldErrors };

/**
 * Validates a form with the server's own schema; each failing field gets its message from
 * `messages` (the first issue per field, in field order). O(fields + issues).
 */
export function checkForm<T>(
  schema: FormSchema<T>,
  input: unknown,
  messages: Readonly<Record<string, string>>,
): Checked<T> {
  const out = schema.safeParse(input);
  if (out.success) return { ok: true, value: out.data };
  const failed = new Set(out.error.issues.map((i) => String(i.path[0] ?? '')));
  const errors: Record<string, string> = {};
  for (const [field, message] of Object.entries(messages)) {
    if (failed.has(field)) errors[field] = message;
  }
  if (Object.keys(errors).length === 0) errors[''] = TEXT.invalid;
  return { ok: false, errors };
}

/** '' → null (optional text and select fields). */
export const orNull = (s: string) => (s.trim() === '' ? null : s);

/** Digits only → number; anything else stays a string so the schema refuses it. */
export const toInt = (s: string) => (/^[0-9]{1,7}$/.test(s.trim()) ? Number(s.trim()) : s);

export const FIELD_TEXT = messages(
  {
    nameAr: 'اسم البنك بالعربية من 2 إلى 120 حرفًا.',
    nameEn: 'اسم البنك بالإنجليزية من 2 إلى 120 حرفًا.',
    slug: 'المعرّف من 3 إلى 40 خانة: أحرف إنجليزية صغيرة وأرقام وشرطة (-) فقط.',
    email: 'أدخل بريدًا إلكترونيًا صحيحًا، مثل name@bank.sa.',
    seatLimit: 'حد المقاعد عدد صحيح من 1 إلى 100,000.',
    branchName: 'اسم الفرع من 2 إلى 120 حرفًا.',
    code: 'رمز الفرع حتى 20 خانة: أحرف إنجليزية وأرقام و _ و - فقط.',
    fullName: 'الاسم الكامل من 2 إلى 100 حرف.',
    role: 'اختر الدور.',
    branchId: 'المتدرّب يحتاج إلى فرع. اختر فرعًا.',
    employeeNo: 'الرقم الوظيفي حتى 30 خانة.',
  },
  {
    nameAr: 'The Arabic bank name is 2 to 120 characters.',
    nameEn: 'The English bank name is 2 to 120 characters.',
    slug: 'The identifier is 3 to 40 characters: lowercase English letters, digits and hyphens (-) only.',
    email: 'Enter a valid email address, such as name@bank.sa.',
    seatLimit: 'The seat limit is a whole number from 1 to 100,000.',
    branchName: 'The branch name is 2 to 120 characters.',
    code: 'The branch code is up to 20 characters: English letters, digits, _ and - only.',
    fullName: 'The full name is 2 to 100 characters.',
    role: 'Choose a role.',
    branchId: 'A trainee needs a branch. Choose a branch.',
    employeeNo: 'The employee number is up to 30 characters.',
  },
);

/** 409 answers of the admin endpoints, in words the admin can act on. */
export const CONFLICT_TEXT: Readonly<Record<string, string>> = messages(
  {
    [SLUG_TAKEN]: 'هذا المعرّف مستخدم. اختر معرّفًا آخر للبنك.',
    [EMAIL_TAKEN]: 'هذا البريد مسجّل مسبقًا في المنصة. استخدم بريدًا آخر.',
    [SEATS_FULL]:
      'وصل البنك إلى حد المقاعد، فلا يمكن إضافة متدرّب نشط. عطّل متدرّبًا أو اطلب زيادة الحد من مسؤول المنصة.',
    [SEATS_BELOW_USAGE]: 'لا يمكن أن يقل حد المقاعد عن عدد المتدرّبين النشطين حاليًا.',
    [BRANCH_NAME_TAKEN]: 'يوجد فرع بهذا الاسم في بنكك (وقد يكون مؤرشفًا). اختر اسمًا آخر.',
    [LAST_ADMIN]: 'لا يمكن تعطيل آخر مسؤول نشط للبنك أو تغيير دوره. أضف مسؤولًا آخر أولًا.',
    [IMPORT_EXPIRED]: 'انتهت صلاحية هذه المعاينة (ساعة واحدة). ارفع الملف من جديد.',
    [IMPORT_STALE]:
      'تغيّرت البيانات منذ المعاينة (بريد سُجّل أو فرع أُرشف)، فلم يُستورد أي مستخدم. ارفع الملف من جديد.',
    [IMPORT_NOTHING]: 'لا توجد صفوف صالحة للاستيراد في هذا الملف.',
  },
  {
    [SLUG_TAKEN]: 'This identifier is taken. Choose another identifier for the bank.',
    [EMAIL_TAKEN]: 'This email is already registered on the platform. Use another email.',
    [SEATS_FULL]:
      'The bank has reached its seat limit, so no active trainee can be added. Deactivate a trainee or ask the platform admin to raise the limit.',
    [SEATS_BELOW_USAGE]:
      'The seat limit cannot be lower than the number of currently active trainees.',
    [BRANCH_NAME_TAKEN]:
      'Your bank already has a branch with this name (it may be archived). Choose another name.',
    [LAST_ADMIN]:
      "The bank's last active admin cannot be deactivated or change role. Add another admin first.",
    [IMPORT_EXPIRED]: 'This preview has expired (one hour). Upload the file again.',
    [IMPORT_STALE]:
      'The data changed since the preview (an email was registered or a branch archived), so no user was imported. Upload the file again.',
    [IMPORT_NOTHING]: 'There are no valid rows to import in this file.',
  },
);

/** Message (current language) for an admin API error. O(1). */
export function adminErrorText(error: ApiError): string {
  if (error.kind === 'conflict') return CONFLICT_TEXT[error.type] ?? errorText({ kind: 'invalid' });
  return errorText(error);
}
