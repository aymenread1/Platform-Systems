import { type ContentKind, LEVELS } from '@beh/shared';
import { toInt } from './form.ts';
import { messages } from './i18n.ts';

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
  /** Read on render: a getter of the current language. */
  readonly label: string;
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

const LABEL = messages(
  {
    unitTitleAr: 'عنوان الوحدة بالعربية',
    unitTitleEn: 'عنوان الوحدة بالإنجليزية',
    objectives: 'أهداف الوحدة',
    phraseEn: 'العبارة بالإنجليزية',
    phraseAr: 'الترجمة العربية',
    term: 'المصطلح',
    termAr: 'المعنى بالعربية',
    definition: 'التعريف بالإنجليزية',
    scenarioTitleAr: 'عنوان الموقف بالعربية',
    scenarioTitleEn: 'عنوان الموقف بالإنجليزية',
    slug: 'المعرّف (slug)',
    level: 'المستوى',
    prompt: 'كلام العميل',
    text: 'نص السؤال',
    weight: 'الوزن',
    listen: 'نص الاستماع (اختياري)',
  },
  {
    unitTitleAr: 'Unit title in Arabic',
    unitTitleEn: 'Unit title in English',
    objectives: 'Unit objectives',
    phraseEn: 'English phrase',
    phraseAr: 'Arabic translation',
    term: 'Term',
    termAr: 'Meaning in Arabic',
    definition: 'Definition in English',
    scenarioTitleAr: 'Scenario title in Arabic',
    scenarioTitleEn: 'Scenario title in English',
    slug: 'Slug',
    level: 'Level',
    prompt: 'Customer line',
    text: 'Question text',
    weight: 'Weight',
    listen: 'Listening text (optional)',
  },
);

/** A field whose label is read in the current language each time (a getter). */
function def(key: string, label: keyof typeof LABEL, rest: Omit<FieldDef, 'key' | 'label'> = {}) {
  return {
    key,
    ...rest,
    get label() {
      return LABEL[label];
    },
  } as FieldDef;
}

const LTR = { dir: 'ltr' } as const;
const LONG_LTR = { dir: 'ltr', long: true } as const;
const LEVEL = def('level', 'level', { choices: LEVEL_CHOICES });
const WEIGHT = def('weight', 'weight', { choices: WEIGHTS });
const TEXT = def('text', 'text', LONG_LTR);

/** The plain fields of each kind, in form order (options are edited apart). */
export const FIELDS: Readonly<Record<ContentKind, readonly FieldDef[]>> = {
  unit: [
    def('title_ar', 'unitTitleAr'),
    def('title_en', 'unitTitleEn', LTR),
    def('objectives_ar', 'objectives', { long: true }),
  ],
  phrase: [def('en', 'phraseEn', LONG_LTR), def('ar', 'phraseAr', { long: true })],
  term: [def('term', 'term', LTR), def('ar', 'termAr'), def('definition', 'definition', LONG_LTR)],
  scenario: [
    def('title_ar', 'scenarioTitleAr'),
    def('title_en', 'scenarioTitleEn', LTR),
    def('slug', 'slug', LTR),
    LEVEL,
  ],
  step: [def('prompt', 'prompt', LONG_LTR)],
  quiz_q: [TEXT, WEIGHT],
  placement_q: [TEXT, def('listen', 'listen', LONG_LTR), WEIGHT],
  final_q: [TEXT, LEVEL, WEIGHT],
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
