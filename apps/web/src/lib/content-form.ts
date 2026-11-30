import { type ContentKind, LEVELS } from '@beh/shared';
import { toInt } from './form.ts';

// T-23 / FR-21: the editor form as plain strings (what inputs hold) and its conversion to and
// from a content body. The body is then checked with the shared schema (checkBody).

export interface OptionRow {
  /** Step options keep their UUID across versions; question options have none (''). */
  id: string;
  text: string;
  grade: string;
  feedback_ar: string;
}

export interface Draft {
  fields: Readonly<Record<string, string>>;
  options: readonly OptionRow[];
  /** Index of the correct option (questions). */
  correct: number;
}

export interface FieldDef {
  key: string;
  label: string;
  dir?: 'ltr';
  long?: boolean;
  choices?: ReadonlyArray<readonly [string, string]>;
}

const LEVEL_CHOICES = LEVELS.map((l) => [l, l] as const);
const WEIGHTS = (['1', '2', '3', '4', '5'] as const).map((w) => [w, w] as const);
const QUESTIONS: ReadonlySet<ContentKind> = new Set(['quiz_q', 'placement_q', 'final_q']);

export const isQuestion = (kind: ContentKind) => QUESTIONS.has(kind);
export const MAX_OPTIONS = 6;
export const MIN_OPTIONS = 2;

/** The plain fields of each kind, in form order (options are edited apart). */
export const FIELDS: Readonly<Record<ContentKind, readonly FieldDef[]>> = {
  unit: [
    { key: 'title_ar', label: 'عنوان الوحدة بالعربية' },
    { key: 'title_en', label: 'عنوان الوحدة بالإنجليزية', dir: 'ltr' },
    { key: 'objectives_ar', label: 'أهداف الوحدة', long: true },
  ],
  phrase: [
    { key: 'en', label: 'العبارة بالإنجليزية', dir: 'ltr', long: true },
    { key: 'ar', label: 'الترجمة العربية', long: true },
  ],
  term: [
    { key: 'term', label: 'المصطلح', dir: 'ltr' },
    { key: 'ar', label: 'المعنى بالعربية' },
    { key: 'definition', label: 'التعريف بالإنجليزية', dir: 'ltr', long: true },
  ],
  scenario: [
    { key: 'title_ar', label: 'عنوان الموقف بالعربية' },
    { key: 'title_en', label: 'عنوان الموقف بالإنجليزية', dir: 'ltr' },
    { key: 'slug', label: 'المعرّف (slug)', dir: 'ltr' },
    { key: 'level', label: 'المستوى', choices: LEVEL_CHOICES },
  ],
  step: [{ key: 'prompt', label: 'كلام العميل', dir: 'ltr', long: true }],
  quiz_q: [
    { key: 'text', label: 'نص السؤال', dir: 'ltr', long: true },
    { key: 'weight', label: 'الوزن', choices: WEIGHTS },
  ],
  placement_q: [
    { key: 'text', label: 'نص السؤال', dir: 'ltr', long: true },
    { key: 'listen', label: 'نص الاستماع (اختياري)', dir: 'ltr', long: true },
    { key: 'weight', label: 'الوزن', choices: WEIGHTS },
  ],
  final_q: [
    { key: 'text', label: 'نص السؤال', dir: 'ltr', long: true },
    { key: 'level', label: 'المستوى', choices: LEVEL_CHOICES },
    { key: 'weight', label: 'الوزن', choices: WEIGHTS },
  ],
};

const newId = () => globalThis.crypto.randomUUID();

export function newOption(kind: ContentKind, grade = '0'): OptionRow {
  return { id: kind === 'step' ? newId() : '', text: '', grade, feedback_ar: '' };
}

/** An empty form of `kind`: two options, level B1, weight 1. O(fields). */
export function emptyDraft(kind: ContentKind): Draft {
  const fields: Record<string, string> = {};
  for (const f of FIELDS[kind])
    fields[f.key] = f.choices ? (f.choices[0] as readonly [string, string])[0] : '';
  if ('level' in fields) fields.level = 'B1';
  const options =
    kind === 'step'
      ? [newOption(kind, '2'), newOption(kind)]
      : isQuestion(kind)
        ? [newOption(kind), newOption(kind)]
        : [];
  return { fields, options, correct: 0 };
}

const str = (v: unknown) => (v === undefined || v === null ? '' : String(v));

/** The form of a stored body. O(fields + options). */
export function toDraft(kind: ContentKind, body: Readonly<Record<string, unknown>>): Draft {
  const fields: Record<string, string> = {};
  for (const f of FIELDS[kind]) fields[f.key] = str(body[f.key]);
  const raw = Array.isArray(body.options) ? (body.options as unknown[]) : [];
  const options = raw.map((o): OptionRow => {
    if (typeof o === 'string') return { id: '', text: o, grade: '0', feedback_ar: '' };
    const r = (o ?? {}) as Record<string, unknown>;
    return {
      id: str(r.id),
      text: str(r.text),
      grade: str(r.grade),
      feedback_ar: str(r.feedback_ar),
    };
  });
  return { fields, options, correct: typeof body.correct === 'number' ? body.correct : 0 };
}

/** The body of a form (numbers parsed; an empty optional listen text left out). O(options). */
export function toBody(kind: ContentKind, d: Draft): Record<string, unknown> {
  const body: Record<string, unknown> = { ...d.fields };
  if (isQuestion(kind)) {
    body.options = d.options.map((o) => o.text);
    body.correct = d.correct;
    body.weight = toInt(d.fields.weight as string);
    if (kind === 'placement_q' && (d.fields.listen as string).trim() === '') delete body.listen;
  }
  if (kind === 'step') {
    body.options = d.options.map((o) => ({
      id: o.id,
      text: o.text,
      grade: toInt(o.grade),
      feedback_ar: o.feedback_ar,
    }));
  }
  return body;
}

/** Removes option `i`, keeping the correct answer on the same option when it survives. O(n). */
export function removeOption(d: Draft, i: number): Draft {
  if (d.options.length <= MIN_OPTIONS) return d;
  const options = d.options.filter((_, j) => j !== i);
  const correct = d.correct === i ? 0 : d.correct > i ? d.correct - 1 : d.correct;
  return { ...d, options, correct };
}

export function addOption(kind: ContentKind, d: Draft): Draft {
  if (d.options.length >= MAX_OPTIONS) return d;
  return { ...d, options: [...d.options, newOption(kind)] };
}

export function setOption(d: Draft, i: number, patch: Partial<OptionRow>): Draft {
  return { ...d, options: d.options.map((o, j) => (j === i ? { ...o, ...patch } : o)) };
}
