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
import { fill, messages } from './i18n.ts';

// T-23 / FR-21 editor client. The server re-checks the role, every FR-21 limit and every publish
// rule; the form only gives the same answer earlier, field by field.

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

export const KIND_TEXT = messages(
  {
    unit: 'الوحدات',
    phrase: 'العبارات',
    quiz_q: 'أسئلة اختبار الوحدة',
    placement_q: 'أسئلة تحديد المستوى',
    final_q: 'أسئلة التقييم الختامي',
    scenario: 'مواقف المحاكي',
    step: 'خطوات المواقف',
    term: 'المفردات',
  },
  {
    unit: 'Units',
    phrase: 'Phrases',
    quiz_q: 'Unit quiz questions',
    placement_q: 'Placement test questions',
    final_q: 'Final assessment questions',
    scenario: 'Simulator scenarios',
    step: 'Scenario steps',
    term: 'Vocabulary',
  },
) satisfies Readonly<Record<ContentKind, string>>;

export const STATUS_TEXT = messages(
  { draft: 'مسودة', published: 'منشور', archived: 'مؤرشف' },
  { draft: 'Draft', published: 'Published', archived: 'Archived' },
) satisfies Readonly<Record<ContentStatus, string>>;

const BADGE = messages(
  { published: 'منشور · نسخة {v}', draft: 'مسودة · نسخة {v}' },
  { published: 'Published · version {v}', draft: 'Draft · version {v}' },
);

/** The badges of a list row: «منشور · نسخة 2» and, when a newer draft waits, «مسودة · نسخة 3». */
export function badges(r: {
  latestVersion: number;
  latestStatus: ContentStatus;
  publishedVersion: number | null;
}): Array<{ text: string; tone: 'ok' | 'warn' | 'off' }> {
  const out: Array<{ text: string; tone: 'ok' | 'warn' | 'off' }> = [];
  if (r.publishedVersion !== null) {
    out.push({ text: fill(BADGE.published, { v: r.publishedVersion }), tone: 'ok' });
  }
  if (r.latestStatus === 'draft')
    out.push({ text: fill(BADGE.draft, { v: r.latestVersion }), tone: 'warn' });
  if (out.length === 0) out.push({ text: STATUS_TEXT.archived, tone: 'off' });
  return out;
}

export const CONTENT_CONFLICT_TEXT: Readonly<Record<string, string>> = messages(
  {
    [CONTENT_STATE]: 'تغيّرت حالة هذا العنصر (نُشر أو أُرشف أو حُذف). حدّث الصفحة وحاول مجددًا.',
    [CONTENT_STALE]: 'عُدّلت المسودة بعد فتحها. حدّث المعاينة ثم انشر.',
    [CONTENT_CAP]:
      'وصل هذا القسم إلى الحد الأعلى (50 سؤال تحديد مستوى، أو 20 سؤالًا لكل وحدة، أو 20 خطوة لكل موقف). أرشف عنصرًا أولًا أو عدّل عنصرًا قائمًا.',
    [CONTENT_POOL]:
      'لا يمكن الأرشفة: يجب أن يبقى 20 سؤالًا منشورًا على الأقل في التقييم الختامي و7 وحدات منشورة على الأقل.',
    [CONTENT_PARENT_UNPUBLISHED]: 'انشر الوحدة أو الموقف الأب أولًا.',
    [CONTENT_HAS_CHILDREN]: 'احذف عناصر هذه المسودة الفرعية أولًا (العبارات أو الأسئلة أو الخطوات).',
    [CONTENT_INVALID]: 'هذه المسودة لا تستوفي قواعد المحتوى. صحّحها واحفظها ثم انشر.',
  },
  {
    [CONTENT_STATE]:
      'The status of this item has changed (published, archived or deleted). Refresh the page and try again.',
    [CONTENT_STALE]: 'The draft was edited after you opened it. Refresh the preview, then publish.',
    [CONTENT_CAP]:
      'This section has reached its limit (50 placement questions, 20 questions per unit, or 20 steps per scenario). Archive an item first or edit an existing one.',
    [CONTENT_POOL]:
      'Cannot archive: at least 20 published final assessment questions and at least 7 published units must remain.',
    [CONTENT_PARENT_UNPUBLISHED]: 'Publish the parent unit or scenario first.',
    [CONTENT_HAS_CHILDREN]:
      'Delete the child items of this draft first (phrases, questions or steps).',
    [CONTENT_INVALID]:
      'This draft does not meet the content rules. Correct it, save it, then publish.',
  },
);

/** Message of an editor API error, in the interface language. O(1). */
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

const MESSAGES: Readonly<Record<string, string>> = messages(
  {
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
  },
  {
    text: 'Question text: 1 to 500 characters.',
    options: '2 to 6 options; a step needs at least one excellent option (grade 2).',
    correct: 'Choose the correct answer from the options.',
    weight: 'Weight is a whole number from 1 to 5.',
    listen: 'Listening text: up to 500 characters.',
    level: 'Choose the level.',
    title_en: 'English title: 1 to 120 characters.',
    title_ar: 'Arabic title: 1 to 120 characters.',
    objectives_ar: 'Objectives: 1 to 500 characters.',
    en: 'English phrase: 1 to 300 characters.',
    ar: 'The Arabic translation is required (up to 300 characters; 200 for a term).',
    term: 'Term: 1 to 100 characters.',
    definition: 'Definition: 1 to 300 characters.',
    slug: 'Slug: 2 to 40 characters, lowercase English letters, digits and hyphens only.',
    prompt: 'Customer line: 1 to 500 characters.',
  },
);

const OPTION_TEXT = messages(
  {
    check: 'تحقّق من هذا الحقل.',
    grade: 'الخيار {n}: اختر الدرجة 0 أو 1 أو 2.',
    fb: 'الخيار {n}: التعليق من 1 إلى 300 حرف.',
    opt: 'الخيار {n}: النص من 1 إلى 300 حرف.',
  },
  {
    check: 'Check this field.',
    grade: 'Option {n}: choose grade 0, 1 or 2.',
    fb: 'Option {n}: feedback must be 1 to 300 characters.',
    opt: 'Option {n}: text must be 1 to 300 characters.',
  },
);

/** The message of one field key (option rows are numbered from 1). O(1). */
export function messageOf(field: string): string {
  const m = /^(opt|grade|fb)-([0-9]+)$/.exec(field);
  if (!m) return MESSAGES[field] ?? OPTION_TEXT.check;
  const n = Number(m[2]) + 1;
  if (m[1] === 'grade') return fill(OPTION_TEXT.grade, { n });
  if (m[1] === 'fb') return fill(OPTION_TEXT.fb, { n });
  return fill(OPTION_TEXT.opt, { n });
}

/** Validates a body with the server's schema; one message per failing field. O(issues). */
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
