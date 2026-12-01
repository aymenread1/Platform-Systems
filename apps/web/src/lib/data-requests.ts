import { ANONYMIZE_ROLE } from '@beh/shared';
import { type ApiError, type FetchLike, request } from './api.ts';
import type { Outcome } from './auth.ts';
import { adminErrorText } from './form.ts';
import { messages } from './i18n.ts';

// FR-23 (PDPL) requests a bank admin makes for a user: export (a file, see DownloadButton) and
// erase (an irreversible anonymisation of a trainee). The server re-checks role, bank, target and
// confirmation; the UI only helps.

const enc = encodeURIComponent;

/** API path (under /api/v1) of a user's data export. */
export const exportPath = (id: string) => `/admin/users/${enc(id)}/data-export`;
export const exportName = (id: string) => `data-export-${id}.json`;

/** The confirmation the server accepts: the email itself, case aside, nothing trimmed. O(n). */
export const confirmMatches = (typed: string, email: string) =>
  typed.length > 0 && typed.toLowerCase() === email.toLowerCase();

/** DELETE /admin/users/:id {confirm}. Never throws. */
export async function eraseUser(
  id: string,
  confirm: string,
  f?: FetchLike,
): Promise<Outcome<null>> {
  const res = await request(`/admin/users/${enc(id)}`, { method: 'DELETE', body: { confirm } }, f);
  return res.ok ? { ok: true, value: null } : res;
}

export const ERASE_TEXT = messages(
  {
    invalid: 'اكتب البريد الإلكتروني للمتدرّب كما هو تمامًا للتأكيد.',
    notFound: 'لم يعد هذا المستخدم موجودًا، فربما حُذفت بياناته للتو.',
    role: 'يمكن حذف بيانات المتدرّبين فقط. عطّل حسابات المسؤولين والمديرين بدلًا من حذفها.',
  },
  {
    invalid: "Type the trainee's email address exactly as shown to confirm.",
    notFound: 'This user no longer exists; their data may have just been erased.',
    role: 'Only trainee data can be erased. Disable admin and manager accounts instead of erasing them.',
  },
);

/** The message for a refused erasure, in the current language. O(1). */
export function eraseErrorText(error: ApiError): string {
  if (error.kind === 'invalid') return ERASE_TEXT.invalid;
  if (error.kind === 'notFound') return ERASE_TEXT.notFound;
  if (error.kind === 'conflict' && error.type === ANONYMIZE_ROLE) return ERASE_TEXT.role;
  return adminErrorText(error);
}
