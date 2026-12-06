import { z } from 'zod';
import { CONTENT_STATUSES, contentKindSchema } from './content.ts';
import { uuidSchema } from './tenant.ts';
import { pgString } from './text.ts';

/**
 * T-23 / FR-21: the platform content editor API (platform_admin only). Bodies are checked with
 * `contentBodySchemas` of content.ts on the server (and in the editor, for the messages); the
 * shapes here only frame them. Full bodies, answers included, go to the platform admin alone.
 */

/** 409 problem types: the rule the action broke (017_content_editor.sql). */
export const CONTENT_STATE = 'urn:beh:problem:content-state';
export const CONTENT_STALE = 'urn:beh:problem:content-stale';
export const CONTENT_CAP = 'urn:beh:problem:content-cap';
export const CONTENT_POOL = 'urn:beh:problem:content-pool';
export const CONTENT_PARENT_UNPUBLISHED = 'urn:beh:problem:content-parent-unpublished';
export const CONTENT_HAS_CHILDREN = 'urn:beh:problem:content-has-children';
export const CONTENT_INVALID = 'urn:beh:problem:content-invalid';

export const CONTENT_PAGE_MAX = 100;
/** Largest request body of the editor (the stored body is capped at 16 KiB by 006). */
export const CONTENT_BODY_LIMIT = 32_768;

export const contentStatusSchema = z.enum(CONTENT_STATUSES);

/** POST /platform/content/:kind — a new item (draft v1) under `parentId` when the kind has one. */
export const contentCreateSchema = z.strictObject({
  parentId: uuidSchema.nullable().default(null),
  body: z.record(pgString(), z.unknown()),
});
/** PUT /platform/content/:kind/:id — the draft's new body (a published item gets draft n+1). */
export const contentSaveSchema = z.strictObject({ body: z.record(pgString(), z.unknown()) });
/** POST /platform/content/publish — the exact draft version shown in the preview. */
export const contentPublishSchema = z.strictObject({
  id: uuidSchema,
  version: z.int().min(1).max(1_000_000),
});
/** PUT /platform/content/:kind/order — every sibling, in the new order. */
export const contentReorderSchema = z.strictObject({
  parentId: uuidSchema.nullable(),
  ids: z.array(uuidSchema).min(1).max(500),
});

/** A query-string integer min–max (no sign, no exponent, at most 6 digits). */
const intParam = (min: number, max: number, dflt: number) =>
  z
    .string()
    .regex(/^[0-9]{1,6}$/)
    .transform(Number)
    .refine((n) => n >= min && n <= max)
    .default(dflt);

/** GET /platform/content/:kind query. */
export const contentListQuerySchema = z.strictObject({
  status: contentStatusSchema.optional(),
  parent: uuidSchema.optional(),
  offset: intParam(0, 100_000, 0),
  limit: intParam(1, CONTENT_PAGE_MAX, 50),
});
export type ContentListQuery = z.infer<typeof contentListQuerySchema>;

export const contentListItemSchema = z.strictObject({
  id: z.uuid(),
  parentId: z.uuid().nullable(),
  position: z.int(),
  latestVersion: z.int().min(1),
  latestStatus: contentStatusSchema,
  publishedVersion: z.int().min(1).nullable(),
  label: z.string(),
});
export type ContentListItem = z.infer<typeof contentListItemSchema>;
export const contentListSchema = z.strictObject({
  items: z.array(contentListItemSchema),
  total: z.int().min(0),
});
export type ContentList = z.infer<typeof contentListSchema>;

export const contentVersionInfoSchema = z.strictObject({
  version: z.int().min(1),
  status: contentStatusSchema,
  createdAt: z.string(),
  publishedAt: z.string().nullable(),
});

/** GET /platform/content/:kind/:id?version= — one version in full plus the learner's view. */
export const contentDetailSchema = z.strictObject({
  id: z.uuid(),
  kind: contentKindSchema,
  parentId: z.uuid().nullable(),
  position: z.int(),
  versions: z.array(contentVersionInfoSchema).min(1),
  version: z.int().min(1),
  status: contentStatusSchema,
  body: z.record(z.string(), z.unknown()),
  /** toPublic(body): exactly what a trainee would get; null when the stored body is invalid. */
  preview: z.record(z.string(), z.unknown()).nullable(),
});
export type ContentDetail = z.infer<typeof contentDetailSchema>;
