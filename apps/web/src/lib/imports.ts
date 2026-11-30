import {
  IMPORT_FILE_ERRORS,
  IMPORT_MAX_BYTES,
  type ImportFileError,
  type ImportPreview,
  type ImportReason,
  importFileProblem,
  importPreviewSchema,
} from '@beh/shared';
import { type ApiError, call, classify, type FetchLike } from './api.ts';
import type { Outcome } from './auth.ts';
import { adminErrorText } from './form.ts';

// FR-07 client: upload answers mapped to words the admin can act on, preview pages, commit. The
// server checks everything again; the size check here only saves a pointless upload.

const enc = encodeURIComponent;
export const PREVIEW_PAGE = 50;

/** Why a whole file was refused, in Arabic. */
export const FILE_ERROR_TEXT: Readonly<Record<ImportFileError | 'too-large', string>> = {
  'too-large': 'حجم الملف أكبر من 5 ميغابايت. قسّمه إلى ملفات أصغر.',
  type: 'نوع الملف غير مدعوم. ارفع ملف CSV أو ملف Excel بامتداد xlsx فقط.',
  encoding: 'ترميز الملف غير مدعوم. احفظه بصيغة CSV UTF-8 ثم أعد رفعه.',
  malformed: 'تعذّرت قراءة الملف لأنه تالف أو غير مكتمل. افتحه واحفظه من جديد.',
  empty: 'الملف فارغ.',
  header:
    'عناوين الأعمدة غير صحيحة. يجب أن يكون الصف الأول عناوين الأعمدة الخمسة بالإنجليزية كما في القالب.',
  'no-rows': 'لا يحتوي الملف على أي صف بعد صف العناوين.',
  'too-many-rows': 'الملف يحتوي على أكثر من 5,000 صف. قسّمه إلى ملفات أصغر.',
  'too-many-cells':
    'الملف يحتوي على عدد كبير جدًا من الخلايا (أكثر من 100,000). احذف الأعمدة والأوراق غير اللازمة.',
  macro: 'الملفات التي تحتوي على وحدات ماكرو (xlsm) غير مسموحة. احفظ الملف بامتداد xlsx.',
};

/** Why one row was refused, in Arabic. */
export const REASON_TEXT: Readonly<Record<ImportReason, string>> = {
  full_name: 'الاسم الكامل من 2 إلى 100 حرف',
  email: 'البريد الإلكتروني غير صحيح',
  email_duplicate: 'البريد مكرّر في الملف',
  email_taken: 'البريد مستخدم',
  role: 'الدور يجب أن يكون trainee أو manager أو bank_admin',
  role_platform: 'لا يمكن منح دور مسؤول المنصة',
  branch: 'اسم الفرع أو رمزه غير صالح',
  branch_required: 'المتدرّب يحتاج إلى فرع',
  branch_archived: 'الفرع مؤرشف',
  employee_no: 'الرقم الوظيفي حتى 30 خانة',
  formula: 'خلية تحتوي على صيغة',
  columns: 'بيانات في عمود غير معروف',
};

export const reasonsText = (reasons: readonly ImportReason[]) =>
  reasons.map((r) => REASON_TEXT[r]).join('، ');

export type UploadOutcome =
  | { ok: true; value: ImportPreview }
  | { ok: false; message: string; error: ApiError | null };

const fileError = (code: ImportFileError | 'too-large'): UploadOutcome => ({
  ok: false,
  message: FILE_ERROR_TEXT[code],
  error: null,
});

/** Refuses before sending what the server would refuse by name or size alone. O(1). */
export function precheck(file: { name: string; size: number }): UploadOutcome | null {
  if (!/\.(csv|xlsx)$/i.test(file.name))
    return fileError(/\.xlsm$/i.test(file.name) ? 'macro' : 'type');
  if (file.size === 0) return fileError('empty');
  if (file.size > IMPORT_MAX_BYTES) return fileError('too-large');
  return null;
}

/** Maps the upload's HTTP answer (status, parsed body) to the preview or a message. O(1). */
export function uploadOutcome(
  status: number,
  body: unknown,
  retryAfter: string | null,
  nowMs: number,
): UploadOutcome {
  if (status === 201) {
    const p = importPreviewSchema.safeParse(body);
    if (p.success) return { ok: true, value: p.data };
    return { ok: false, message: adminErrorText({ kind: 'server' }), error: { kind: 'server' } };
  }
  if (status === 413) return fileError('too-large');
  const type = (body as { type?: unknown } | null)?.type;
  const code = IMPORT_FILE_ERRORS.find((c) => importFileProblem(c) === type);
  if (status === 422 && code) return fileError(code);
  const error = classify(status, retryAfter, typeof type === 'string' ? type : undefined, nowMs);
  return { ok: false, message: adminErrorText(error), error };
}

export const loadImportPage = (
  id: string,
  offset: number,
  f?: FetchLike,
): Promise<Outcome<ImportPreview>> =>
  call(
    `/admin/imports/${enc(id)}?offset=${offset}&limit=${PREVIEW_PAGE}`,
    importPreviewSchema,
    {},
    f,
  );

export const commitImport = (id: string, f?: FetchLike): Promise<Outcome<ImportPreview>> =>
  call(`/admin/imports/${enc(id)}/commit`, importPreviewSchema, { method: 'POST' }, f);

/** Seats left after the import, negative when it would not fit. O(1). */
export const seatsAfter = (p: ImportPreview) => p.seats.limit - p.seats.used - p.seats.needed;
