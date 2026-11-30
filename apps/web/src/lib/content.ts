import {
  CONTENT_CAP,
  CONTENT_HAS_CHILDREN,
  CONTENT_INVALID,
  CONTENT_PARENT_UNPUBLISHED,
  CONTENT_POOL,
  CONTENT_STALE,
  CONTENT_STATE,
  type ContentDetail,
  type ContentKind,
  type ContentList,
  type ContentStatus,
  contentBodySchemas,
  contentDetailSchema,
  contentListSchema,
} from '@beh/shared';
import { type ApiError, call, type FetchLike, request } from './api.ts';
import type { Outcome } from './auth.ts';
import { adminErrorText, type Checked, type FieldErrors } from './form.ts';

// T-23 / FR-21 editor client. The server re-checks the role, every FR-21 limit and every publish
// rule; the form only gives the same answer earlier, in Arabic, field by field.

const enc = encodeURIComponent;
const BASE = '/platform/content';
export const PAGE = 20;

export interface ListFilter {
  status: '' | ContentStatus;
  parent: string;
  offset: number;
}

export function listQuery(f: ListFilter, limit = PAGE): string {
  const p = new URLSearchParams();
  if (f.status) p.set('status', f.status);
  if (f.parent) p.set('parent', f.parent);
  if (f.offset > 0) p.set('offset', String(f.offset));
  p.set('limit', String(limit));
  return p.toString();
}

export const listContent = (kind: ContentKind, f: ListFilter, x?: FetchLike, limit?: number) =>
  call(`${BASE}/${kind}?${listQuery(f, limit)}`, contentListSchema, {}, x);
export const getContent = (kind: ContentKind, id: string, version?: number, x?: FetchLike) =>
  call(
    `${BASE}/${kind}/${enc(id)}${version ? `?version=${version}` : ''}`,
    contentDetailSchema,
    {},
    x,
  );
export const createContent = (
  kind: ContentKind,
  parentId: string | null,
  body: object,
  x?: FetchLike,
) => call(`${BASE}/${kind}`, contentDetailSchema, { method: 'POST', body: { parentId, body } }, x);
export const saveContent = (kind: ContentKind, id: string, body: object, x?: FetchLike) =>
  call(`${BASE}/${kind}/${enc(id)}`, contentDetailSchema, { method: 'PUT', body: { body } }, x);
export const publishContent = (id: string, version: number, x?: FetchLike) =>
  call(`${BASE}/publish`, contentDetailSchema, { method: 'POST', body: { id, version } }, x);
export const archiveContent = (kind: ContentKind, id: string, x?: FetchLike) =>
  call(`${BASE}/${kind}/${enc(id)}/archive`, contentDetailSchema, { method: 'POST' }, x);

export async function deleteDraft(
  kind: ContentKind,
  id: string,
  x?: FetchLike,
): Promise<Outcome<null>> {
  const res = await request(`${BASE}/${kind}/${enc(id)}`, { method: 'DELETE' }, x);
  return res.ok ? { ok: true, value: null } : res;
}

export type { ContentDetail, ContentList };

export const KIND_TEXT: Readonly<Record<ContentKind, string>> = {
  unit: 'الوحدات',
  phrase: 'العبارات',
  quiz_q: 'أسئلة اختبار الوحدة',
  placement_q: 'أسئلة تحديد المستوى',
  final_q: 'أسئلة التقييم الختامي',
  scenario: 'مواقف المحاكي',
  step: 'خطوات المواقف',
  term: 'المفردات',
};

export const STATUS_TEXT: Readonly<Record<ContentStatus, string>> = {
  draft: 'مسودة',
  published: 'منشور',
  archived: 'مؤرشف',
};

/** The badges of a list row: «منشور · نسخة 2» and, when a newer draft waits, «مسودة · نسخة 3». */
export function badges(r: {
  latestVersion: number;
  latestStatus: ContentStatus;
  publishedVersion: number | null;
}): Array<{ text: string; tone: 'ok' | 'warn' | 'off' }> {
  const out: Array<{ text: string; tone: 'ok' | 'warn' | 'off' }> = [];
  if (r.publishedVersion !== null) {
    out.push({ text: `منشور · نسخة ${r.publishedVersion}`, tone: 'ok' });
  }
  if (r.latestStatus === 'draft')
    out.push({ text: `مسودة · نسخة ${r.latestVersion}`, tone: 'warn' });
  if (out.length === 0) out.push({ text: STATUS_TEXT.archived, tone: 'off' });
  return out;
}

export const CONTENT_CONFLICT_TEXT: Readonly<Record<string, string>> = {
  [CONTENT_STATE]: 'تغيّرت حالة هذا العنصر (نُشر أو أُرشف أو حُذف). حدّث الصفحة وحاول مجددًا.',
  [CONTENT_STALE]: 'عُدّلت المسودة بعد فتحها. حدّث المعاينة ثم انشر.',
  [CONTENT_CAP]:
    'وصل هذا القسم إلى الحد الأعلى (50 سؤال تحديد مستوى، أو 20 سؤالًا لكل وحدة، أو 20 خطوة لكل موقف). أرشف عنصرًا أولًا أو عدّل عنصرًا قائمًا.',
  [CONTENT_POOL]:
    'لا يمكن الأرشفة: يجب أن يبقى 20 سؤالًا منشورًا على الأقل في التقييم الختامي و7 وحدات منشورة على الأقل.',
  [CONTENT_PARENT_UNPUBLISHED]: 'انشر الوحدة أو الموقف الأب أولًا.',
  [CONTENT_HAS_CHILDREN]: 'احذف عناصر هذه المسودة الفرعية أولًا (العبارات أو الأسئلة أو الخطوات).',
  [CONTENT_INVALID]: 'هذه المسودة لا تستوفي قواعد المحتوى. صحّحها واحفظها ثم انشر.',
};

/** Arabic message of an editor API error. O(1). */
export function contentErrorText(error: ApiError): string {
  if (error.kind === 'conflict' && CONTENT_CONFLICT_TEXT[error.type]) {
    return CONTENT_CONFLICT_TEXT[error.type] as string;
  }
  return adminErrorText(error);
}

/** Field key of a Zod issue path: options[i].x → `opt-i`, `grade-i`, `fb-i`. O(1). */
export function fieldOf(path: readonly PropertyKey[]): string {
  const [head, index, leaf] = path;
  if (head !== 'options' || typeof index !== 'number') return String(head ?? '');
  if (leaf === 'grade') return `grade-${index}`;
  if (leaf === 'feedback_ar') return `fb-${index}`;
  return `opt-${index}`;
}

const MESSAGES: Readonly<Record<string, string>> = {
  text: 'نص السؤال من 1 إلى 500 حرف.',
  options: 'من 2 إلى 6 خيارات، وللخطوة خيار ممتاز (درجة 2) واحد على الأقل.',
  correct: 'اختر الإجابة الصحيحة من بين الخيارات.',
  weight: 'الوزن عدد صحيح من 1 إلى 5.',
  listen: 'نص الاستماع حتى 500 حرف.',
  level: 'اختر المستوى.',
  title_en: 'العنوان بالإنجليزية من 1 إلى 120 حرفًا.',
  title_ar: 'العنوان بالعربية من 1 إلى 120 حرفًا.',
  objectives_ar: 'الأهداف من 1 إلى 500 حرف.',
  en: 'العبارة بالإنجليزية من 1 إلى 300 حرف.',
  ar: 'الترجمة العربية مطلوبة (حتى 300 حرف، وللمفردة حتى 200).',
  term: 'المصطلح من 1 إلى 100 حرف.',
  definition: 'التعريف من 1 إلى 300 حرف.',
  slug: 'المعرّف من 2 إلى 40 خانة: أحرف إنجليزية صغيرة وأرقام وشرطة.',
  prompt: 'كلام العميل من 1 إلى 500 حرف.',
};

/** The message of one field key (option rows are numbered from 1). O(1). */
export function messageOf(field: string): string {
  const m = /^(opt|grade|fb)-([0-9]+)$/.exec(field);
  if (!m) return MESSAGES[field] ?? 'تحقّق من هذا الحقل.';
  const n = Number(m[2]) + 1;
  if (m[1] === 'grade') return `الخيار ${n}: اختر الدرجة 0 أو 1 أو 2.`;
  if (m[1] === 'fb') return `الخيار ${n}: التعليق من 1 إلى 300 حرف.`;
  return `الخيار ${n}: النص من 1 إلى 300 حرف.`;
}

/** Validates a body with the server's schema; one Arabic message per failing field. O(issues). */
export function checkBody(kind: ContentKind, body: object): Checked<object> {
  const out = contentBodySchemas[kind].safeParse(body);
  if (out.success) return { ok: true, value: body };
  const errors: Record<string, string> = {};
  for (const issue of out.error.issues) {
    const field = fieldOf(issue.path);
    errors[field] ??= messageOf(field);
  }
  return { ok: false, errors: errors as FieldErrors };
}
