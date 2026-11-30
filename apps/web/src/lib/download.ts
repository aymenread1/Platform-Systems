import { CERTIFICATE_REVOKED, EXPORT_TOO_LARGE, PDF_BUSY } from '@beh/shared';
import { classify, type FetchLike, sessionEnded } from './api.ts';
import { parseRetryAfter } from './countdown.ts';
import { type ReportFilter, type TableState, tableParams } from './reports.ts';

// FR-17 / FR-19 downloads: the file is fetched (so a refusal shows as a message, not as a JSON
// page), then handed to the browser as a blob. The server checks scope, size and role.

export interface DownloadedFile {
  blob: Blob;
  filename: string;
}

export type DownloadError =
  | { kind: 'busy'; retryAfter: number }
  | { kind: 'tooLarge' }
  | { kind: 'revoked' }
  | { kind: 'unauthorized' | 'forbidden' | 'notFound' | 'invalid' | 'server' | 'network' };

export type DownloadOutcome =
  | { ok: true; file: DownloadedFile }
  | { ok: false; error: DownloadError };

/** The file name of `attachment; filename="x.pdf"`, else `fallback`. O(n). */
export function attachmentName(header: string | null, fallback: string): string {
  const m = /filename="([^"\\/]+)"/.exec(header ?? '');
  return m ? (m[1] as string) : fallback;
}

/** The problem type of a JSON error body; a body that is not JSON has none. */
async function problemType(res: Response): Promise<string | undefined> {
  if (!/json/.test(res.headers.get('content-type') ?? '')) return undefined;
  const body = (await res.json().then(
    (x: unknown) => x,
    () => null,
  )) as { type?: unknown } | null;
  return typeof body?.type === 'string' ? body.type : undefined;
}

/** What a refused download means for the user. O(1). */
export async function downloadError(res: Response, nowMs: number): Promise<DownloadError> {
  const type = await problemType(res);
  if (res.status === 503 && type === PDF_BUSY) {
    return { kind: 'busy', retryAfter: parseRetryAfter(res.headers.get('retry-after'), nowMs) };
  }
  if (res.status === 422 && type === EXPORT_TOO_LARGE) return { kind: 'tooLarge' };
  if (res.status === 409 && type === CERTIFICATE_REVOKED) return { kind: 'revoked' };
  const e = classify(res.status, null, type, nowMs);
  if (e.kind === 'privacy' || e.kind === 'conflict' || e.kind === 'limited') {
    return { kind: e.kind === 'privacy' ? 'forbidden' : 'invalid' };
  }
  return { kind: e.kind };
}

/** GET /api/v1{path} as a file. Never throws. */
export async function fetchFile(
  path: string,
  fallbackName: string,
  fetchImpl: FetchLike = fetch,
): Promise<DownloadOutcome> {
  let res: Response;
  try {
    res = await fetchImpl(`/api/v1${path}`, { method: 'GET', credentials: 'same-origin' });
  } catch {
    return { ok: false, error: { kind: 'network' } };
  }
  if (!res.ok) {
    const error = await downloadError(res, Date.now());
    if (error.kind === 'unauthorized') sessionEnded();
    return { ok: false, error };
  }
  const name = attachmentName(res.headers.get('content-disposition'), fallbackName);
  return { ok: true, file: { blob: await res.blob(), filename: name } };
}

/** The export URL of the table on screen: its filters, search and sort, no paging. O(fields). */
export function exportPath(f: ReportFilter, t: TableState, format: 'xlsx' | 'pdf'): string {
  const p = new URLSearchParams(tableParams(f, t));
  p.delete('page');
  p.delete('page_size');
  p.set('format', format);
  return `/reports/export?${p.toString()}`;
}

/** The message shown for a failed download. O(1). */
export function downloadErrorText(e: DownloadError): string {
  switch (e.kind) {
    case 'busy':
      return `الخادم مشغول بتوليد ملفات أخرى. حاول بعد ${e.retryAfter} ثوانٍ.`;
    case 'tooLarge':
      return 'النتائج أكثر من 10,000 صف. ضيّق التصفية (فرع أو فترة أو بحث) ثم صدّر.';
    case 'revoked':
      return 'هذه الشهادة ملغاة، فلا يمكن تنزيلها.';
    case 'network':
      return 'تعذّر الاتصال بالخادم. تحقق من الشبكة وحاول مجددًا.';
    case 'forbidden':
    case 'notFound':
      return 'لا تملك صلاحية تنزيل هذا الملف.';
    default:
      return 'تعذّر تنزيل الملف. حاول مجددًا.';
  }
}
