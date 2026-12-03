import { z } from 'zod';
import { hasNoNullByte, NULL_BYTE } from './text.ts';

/**
 * T-07 / FR-21 (model), FR-24: the global training content. Every row of `content_versions` holds
 * one `body` whose shape depends on the item's kind. The full body (with correct answers, option
 * grades and feedback) never leaves the server: the browser only ever gets `toPublic(...)`.
 */
export const CONTENT_KINDS = [
  'unit',
  'phrase',
  'quiz_q',
  'placement_q',
  'final_q',
  'scenario',
  'step',
  'term',
] as const;
export type ContentKind = (typeof CONTENT_KINDS)[number];
export const contentKindSchema = z.enum(CONTENT_KINDS);

export const CONTENT_STATUSES = ['draft', 'published', 'archived'] as const;
export type ContentStatus = (typeof CONTENT_STATUSES)[number];

/** The kind a child's parent must have; kinds not listed here have no parent. */
export const CONTENT_PARENT: Partial<Record<ContentKind, ContentKind>> = {
  phrase: 'unit',
  quiz_q: 'unit',
  step: 'scenario',
};

export const LEVELS = ['A2', 'B1', 'B2', 'C1'] as const;
export const levelSchema = z.enum(LEVELS);

const text = (max: number) => z.string().min(1).max(max).refine(hasNoNullByte, NULL_BYTE);

/** FR-21: question text 1–500, 2–6 options of 1–300 chars, one correct index in range, weight 1–5. */
const questionShape = {
  text: text(500),
  options: z.array(text(300)).min(2).max(6),
  correct: z.int(),
  weight: z.int().min(1).max(5),
};
type QuestionLike = { options: string[]; correct: number };
const correctInRange = (q: QuestionLike) => q.correct >= 0 && q.correct < q.options.length;
const correctIssue = { message: 'correct must index one of the options', path: ['correct'] };

export const quizQuestionSchema = z
  .strictObject(questionShape)
  .refine(correctInRange, correctIssue);
export const placementQuestionSchema = z
  .strictObject({ ...questionShape, listen: text(500).optional() })
  .refine(correctInRange, correctIssue);
export const finalQuestionSchema = z
  .strictObject({ ...questionShape, level: levelSchema })
  .refine(correctInRange, correctIssue);

export const unitSchema = z.strictObject({
  title_en: text(120),
  title_ar: text(120),
  objectives_ar: text(500),
});
export const phraseSchema = z.strictObject({ en: text(300), ar: text(300) });
export const termSchema = z.strictObject({ term: text(100), ar: text(200), definition: text(300) });
export const scenarioSchema = z.strictObject({
  slug: z.string().regex(/^[a-z0-9-]{2,40}$/),
  title_en: text(120),
  title_ar: text(120),
  level: levelSchema,
});

/** A-08 grades: 2 excellent, 1 acceptable, 0 wrong. Option ids are unique within the step. */
export const stepOptionSchema = z.strictObject({
  id: z.uuid(),
  text: text(300),
  grade: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  feedback_ar: text(300),
});
export const stepSchema = z
  .strictObject({ prompt: text(500), options: z.array(stepOptionSchema).min(2).max(6) })
  .refine((s) => s.options.some((o) => o.grade === 2), {
    message: 'a step needs an excellent (grade 2) option',
    path: ['options'],
  })
  .refine((s) => new Set(s.options.map((o) => o.id)).size === s.options.length, {
    message: 'option ids must be unique within the step',
    path: ['options'],
  });

export const contentBodySchemas = {
  unit: unitSchema,
  phrase: phraseSchema,
  quiz_q: quizQuestionSchema,
  placement_q: placementQuestionSchema,
  final_q: finalQuestionSchema,
  scenario: scenarioSchema,
  step: stepSchema,
  term: termSchema,
} as const;
export type ContentBody<K extends ContentKind> = z.infer<(typeof contentBodySchemas)[K]>;

/** Validates `body` for `kind`; the error lists every failing field. */
export function parseContentBody<K extends ContentKind>(kind: K, body: unknown): ContentBody<K> {
  return contentBodySchemas[kind].parse(body) as ContentBody<K>;
}

// ---- Public projection: what the browser may see --------------------------------------------

const publicQuestion = { text: text(500), options: z.array(text(300)).min(2).max(6) };
export const publicBodySchemas = {
  unit: unitSchema,
  phrase: phraseSchema,
  quiz_q: z.strictObject(publicQuestion),
  placement_q: z.strictObject({ ...publicQuestion, listen: text(500).optional() }),
  final_q: z.strictObject(publicQuestion),
  scenario: scenarioSchema,
  step: z.strictObject({
    prompt: text(500),
    options: z
      .array(z.strictObject({ id: z.uuid(), text: text(300) }))
      .min(2)
      .max(6),
  }),
  term: termSchema,
} as const;
export type PublicBody<K extends ContentKind> = z.infer<(typeof publicBodySchemas)[K]>;

/** Field names that reveal or weigh a grade and therefore must never appear in a public body. */
export const ANSWER_FIELDS = ['correct', 'weight', 'grade', 'feedback_ar'] as const;

/**
 * Strips answers from a validated body: questions lose `correct` and `weight` (and a final
 * question its level), step options lose `grade` and `feedback_ar`. Builds a new object from an
 * allow-list, so a field added to a body later stays private until it is listed here. O(options).
 */
export function toPublic<K extends ContentKind>(kind: K, body: ContentBody<K>): PublicBody<K> {
  const b = body as Record<string, unknown>;
  switch (kind) {
    case 'quiz_q':
    case 'final_q':
      return { text: b.text, options: [...(b.options as string[])] } as PublicBody<K>;
    case 'placement_q': {
      const q = { text: b.text, options: [...(b.options as string[])] };
      return (b.listen === undefined ? q : { ...q, listen: b.listen }) as PublicBody<K>;
    }
    case 'step': {
      const options = (b.options as Array<{ id: string; text: string }>).map((o) => ({
        id: o.id,
        text: o.text,
      }));
      return { prompt: b.prompt, options } as PublicBody<K>;
    }
    default:
      return publicBodySchemas[kind].parse(body) as PublicBody<K>;
  }
}

// ---- Seed file format (db/seed/content.json, FR-24) --------------------------------------------

/** A stable key such as `unit:3`, `unit:3/quiz:2` or `scenario:fx/step:1`; ids derive from it. */
export const contentKeySchema = z.string().regex(/^[a-z_]+:[a-z0-9-]+(\/[a-z_]+:[a-z0-9-]+)*$/);

export const contentSeedItemSchema = z
  .strictObject({
    key: contentKeySchema,
    kind: contentKindSchema,
    parent: contentKeySchema.nullable(),
    position: z.int().min(1).max(10_000),
    body: z.unknown(),
  })
  .superRefine((item, ctx) => {
    const parsed = contentBodySchemas[item.kind].safeParse(item.body);
    for (const issue of parsed.error?.issues ?? []) {
      ctx.addIssue({ code: 'custom', message: issue.message, path: ['body', ...issue.path] });
    }
    if ((CONTENT_PARENT[item.kind] === undefined) !== (item.parent === null)) {
      ctx.addIssue({ code: 'custom', message: `parent does not fit kind ${item.kind}` });
    }
  });
export type ContentSeedItem = z.infer<typeof contentSeedItemSchema>;
