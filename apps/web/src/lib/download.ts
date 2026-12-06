import { CERTIFICATE_REVOKED, EXPORT_MAX_ROWS, EXPORT_TOO_LARGE, PDF_BUSY } from '@beh/shared';
import { classify, type FetchLike, sessionEnded } from './api.ts';
import { parseRetryAfter } from './countdown.ts';
import { fill, formatNumber, messages } from './i18n.ts';
import { type ReportFilter, type TableState, tableParams } from './reports.ts';

// FR-17 / FR-19 downloads: the file is fetched (so a refusal shows as a message, not as a JSON
// page), then handed to the browser as a blob. The server checks scope, size and role.

export const DOWNLOAD_TEXT = messages(
  {
    preparing: 'جارٍ التجهيز…',
    busy: 'الخادم مشغول بتوليد ملفات أخرى. حاول بعد {s} ثوانٍ.',
    tooLargePdf:
      'النتائج أكثر من {max} صف، وهو حد ملف PDF. صدّر Excel (حتى {excel} صف) أو ضيّق التصفية.',
    tooLarge: 'النتائج أكثر من {max} صف. ضيّق التصفية (فرع أو فترة أو بحث) ثم صدّر.',
    revoked: 'هذه الشهادة ملغاة، فلا يمكن تنزيلها.',
    network: 'تعذّر الاتصال بالخادم. تحقق من الشبكة وحاول مجددًا.',
    forbidden: 'لا تملك صلاحية تنزيل هذا الملف.',
    failed: 'تعذّر تنزيل الملف. حاول مجددًا.',
  },
  {
    preparing: 'Preparing…',
    busy: 'The server is busy generating other files. Try again in {s} seconds.',
    tooLargePdf:
      'The results exceed {max} rows, the PDF limit. Export to Excel (up to {excel} rows) or narrow the filters.',
    tooLarge:
      'The results exceed {max} rows. Narrow the filters (branch, period or search), then export.',
    revoked: 'This certificate has been revoked, so it cannot be downloaded.',
    network: 'Could not reach the server. Check your connection and try again.',
    forbidden: 'You do not have permission to download this file.',
    failed: 'Could not download the file. Try again.',
  },
);

export interface DownloadedFile {
  blob: Blob;
  filename: string;
}

export type DownloadError =
  | { kind: 'busy'; retryAfter: number }
  | { kind: 'tooLarge'; maxRows: number }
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

/** The problem type (and row cap) of a JSON error body; a body that is not JSON has neither. */
async function problemOf(res: Response): Promise<{ type?: string; maxRows?: number }> {
  if (!/json/.test(res.headers.get('content-type') ?? '')) return {};
  const body = (await res.json().then(
    (x: unknown) => x,
    () => null,
  )) as { type?: unknown; maxRows?: unknown } | null;
  return {
    ...(typeof body?.type === 'string' ? { type: body.type } : {}),
    ...(Number.isInteger(body?.maxRows) ? { maxRows: body?.maxRows as number } : {}),
  };
}

/** What a refused download means for the user. O(1). */
export async function downloadError(res: Response, nowMs: number): Promise<DownloadError> {
  const { type, maxRows = EXPORT_MAX_ROWS } = await problemOf(res);
  // T-25: a full PDF queue, another export of this session still running, the bank's export rate
  // or a saturated server (429 / 503 with Retry-After) all mean «wait and try again».
  const wait = res.headers.get('retry-after');
  if (res.status === 503 && (type === PDF_BUSY || wait !== null)) {
    return { kind: 'busy', retryAfter: parseRetryAfter(wait, nowMs) };
  }
  if (res.status === 422 && type === EXPORT_TOO_LARGE) return { kind: 'tooLarge', maxRows };
  if (res.status === 409 && type === CERTIFICATE_REVOKED) return { kind: 'revoked' };
  const e = classify(res.status, wait, type, nowMs);
  if (e.kind === 'limited') return { kind: 'busy', retryAfter: e.retryAfter };
  if (e.kind === 'privacy' || e.kind === 'conflict') {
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
  // A fetched PDF carries its name in X-Filename (server attachment.ts: Edge would swallow it).
  const xName = res.headers.get('x-filename');
  const disposition = xName
    ? `attachment; filename="${xName}"`
    : res.headers.get('content-disposition');
  const name = attachmentName(disposition, fallbackName);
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
      return fill(DOWNLOAD_TEXT.busy, { s: e.retryAfter });
    case 'tooLarge': {
      const vars = { max: formatNumber(e.maxRows), excel: formatNumber(EXPORT_MAX_ROWS) };
      return fill(
        e.maxRows < EXPORT_MAX_ROWS ? DOWNLOAD_TEXT.tooLargePdf : DOWNLOAD_TEXT.tooLarge,
        vars,
      );
    }
    case 'revoked':
      return DOWNLOAD_TEXT.revoked;
    case 'network':
      return DOWNLOAD_TEXT.network;
    case 'forbidden':
    case 'notFound':
      return DOWNLOAD_TEXT.forbidden;
    default:
      return DOWNLOAD_TEXT.failed;
  }
}
