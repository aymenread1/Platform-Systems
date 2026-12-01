import { z } from 'zod';
import { levelSchema } from './content.ts';
import { uuidSchema } from './tenant.ts';

/**
 * T-17 / T-18 (FR-15, FR-16): report filters and answers. The measures are computed by the
 * database (015_reports.sql, report_rows); these schemas are the API boundary both sides share.
 */

/** FR-15 alerts: a trainee lags with completion below 50% or a test average below 70%. */
export const LAGGARD_COMPLETION = 50;
export const LAGGARD_AVERAGE = 70;
/** FR-16: the longest period, in days between `from` and `to`. */
export const REPORT_SPAN_MAX_DAYS = 366;
/** Laggards listed on the dashboard (all of them are counted). */
export const LAGGARDS_SHOWN = 20;
export const REPORT_PAGE_MIN = 10;
export const REPORT_PAGE_MAX = 100;
export const REPORT_PAGE_DEFAULT = 25;
/** 10,000 trainees (NFR-02) at the smallest page size. */
export const REPORT_PAGE_LAST = 1000;
export const REPORT_QUERY_MAX = 100;

const DAY_MS = 86_400_000;
/** Riyadh is UTC+3 all year (no daylight saving). */
const RIYADH_OFFSET_MS = 3 * 3_600_000;

/**
 * Midnight in Riyadh that starts the calendar day `ymd` (YYYY-MM-DD), as a UTC instant; null for
 * anything that is not a real date (2026-02-30, 2026-13-01, 26-1-1). O(1).
 */
export function riyadhMidnight(ymd: string): Date | null {
  const m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(ymd);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const utc = Date.UTC(y, mo - 1, d);
  const back = new Date(utc);
  if (y < 2000 || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return new Date(utc - RIYADH_OFFSET_MS);
}

/** Calendar days from `from` to `to` (both valid YYYY-MM-DD); negative when `to` is earlier. */
export const spanDays = (from: string, to: string) =>
  Math.round(
    ((riyadhMidnight(to) as Date).getTime() - (riyadhMidnight(from) as Date).getTime()) / DAY_MS,
  );

const dateParam = z.string().refine((s) => riyadhMidnight(s) !== null, 'not a date');

/**
 * The shared filter: an optional branch and an optional period. The period is given whole (both
 * dates or neither), from ≤ to, at most 366 days apart; it covers Riyadh days from 00:00 of
 * `from` up to (not including) 00:00 of the day after `to`.
 */
const filterShape = {
  branch: uuidSchema.optional(),
  from: dateParam.optional(),
  to: dateParam.optional(),
};

type Filter = { from?: string | undefined; to?: string | undefined };

/** Both dates or neither; real dates; from ≤ to ≤ from + 366 days. O(1). */
export function periodOk(f: Filter): boolean {
  if (f.from === undefined || f.to === undefined) return f.from === f.to;
  if (riyadhMidnight(f.from) === null || riyadhMidnight(f.to) === null) return false;
  const span = spanDays(f.from, f.to);
  return span >= 0 && span <= REPORT_SPAN_MAX_DAYS;
}
const periodIssue = { message: 'period must be whole, ordered and at most 366 days' };

export const reportFilterSchema = z.strictObject(filterShape).refine(periodOk, periodIssue);
export type ReportFilter = z.infer<typeof reportFilterSchema>;

/** The period as instants for the database: [from 00:00, day after `to` 00:00) Riyadh time. */
export function periodBounds(f: Filter): { from: Date | null; to: Date | null } {
  if (f.from === undefined || f.to === undefined) return { from: null, to: null };
  const end = riyadhMidnight(f.to) as Date;
  return { from: riyadhMidnight(f.from), to: new Date(end.getTime() + DAY_MS) };
}

export const REPORT_SORTS = ['name', 'branch', 'completion', 'average', 'before', 'after'] as const;
export const reportSortSchema = z.enum(REPORT_SORTS);
export type ReportSort = z.infer<typeof reportSortSchema>;

const intParam = (min: number, max: number) =>
  z
    .string()
    .regex(/^[1-9][0-9]{0,3}$/)
    .transform(Number)
    .refine((n) => n >= min && n <= max);

/** Search text: trimmed, ≤ 100 characters, no control characters (never reach SQL as code). */
const searchParam = z
  .string()
  .trim()
  .max(REPORT_QUERY_MAX)
  .refine((s) => !/\p{Cc}/u.test(s), 'control character');

/** GET /reports/trainees: the filter plus search, a whitelisted sort, direction and paging. */
export const traineeQuerySchema = z
  .strictObject({
    ...filterShape,
    q: searchParam.optional(),
    sort: reportSortSchema.default('name'),
    dir: z.enum(['asc', 'desc']).default('asc'),
    page: intParam(1, REPORT_PAGE_LAST).default(1),
    page_size: intParam(REPORT_PAGE_MIN, REPORT_PAGE_MAX).default(REPORT_PAGE_DEFAULT),
  })
  .refine(periodOk, periodIssue);
export type TraineeQuery = z.infer<typeof traineeQuerySchema>;

const pct = z.number().min(0).max(100);
const levelCounts = z.strictObject({
  A2: z.int().min(0),
  B1: z.int().min(0),
  B2: z.int().min(0),
  C1: z.int().min(0),
  none: z.int().min(0),
});
export type LevelCounts = z.infer<typeof levelCounts>;

/** One trainee's measures; completion and average are rounded to one decimal for display. */
const measures = {
  id: z.uuid(),
  fullName: z.string(),
  branchName: z.string(),
  completion: pct.nullable(),
  average: pct.nullable(),
  /** Alert flags, decided on the unrounded values (49.96% lags even though it shows 50.0). */
  lowCompletion: z.boolean(),
  lowAverage: z.boolean(),
};

export const reportBranchSchema = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  archived: z.boolean(),
});
export type ReportBranch = z.infer<typeof reportBranchSchema>;

export const reportSummarySchema = z.strictObject({
  /** The branches the caller may report on (the filter's choices). */
  branches: z.array(reportBranchSchema),
  /** Active trainees in scope; 0 is the empty state (completion and average are then null). */
  trainees: z.int().min(0),
  completion: pct.nullable(),
  average: pct.nullable(),
  levels: z.strictObject({ before: levelCounts, after: levelCounts }),
  laggards: z.strictObject({
    total: z.int().min(0),
    items: z.array(z.strictObject(measures)).max(LAGGARDS_SHOWN),
  }),
});
export type ReportSummary = z.infer<typeof reportSummarySchema>;

export const traineeRowSchema = z.strictObject({
  ...measures,
  email: z.string(),
  employeeNo: z.string().nullable(),
  before: levelSchema.nullable(),
  after: levelSchema.nullable(),
});
export type TraineeRow = z.infer<typeof traineeRowSchema>;

export const traineePageSchema = z.strictObject({
  items: z.array(traineeRowSchema).max(REPORT_PAGE_MAX),
  total: z.int().min(0),
  page: z.int().min(1),
  pageSize: z.int().min(REPORT_PAGE_MIN).max(REPORT_PAGE_MAX),
});
export type TraineePage = z.infer<typeof traineePageSchema>;

/** FR-17: the most rows one export may hold; a larger result is refused (narrow the filters). */
export const EXPORT_MAX_ROWS = 10_000;
/**
 * FR-17 / T-25: the most rows of a PDF export (≈ 70 A4 pages), so it renders within NFR-04's 5 s;
 * a larger result is refused with EXPORT_TOO_LARGE and `maxRows` (use XLSX or narrow the filters).
 */
export const PDF_MAX_ROWS = 2_000;
/** The most rows of an export in `format`. O(1). */
export const exportMaxRows = (format: 'xlsx' | 'pdf') =>
  format === 'pdf' ? PDF_MAX_ROWS : EXPORT_MAX_ROWS;
export const EXPORT_FORMATS = ['xlsx', 'pdf'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];
/** 422 type of an export whose filters match more rows than its format allows (`maxRows`). */
export const EXPORT_TOO_LARGE = 'urn:beh:problem:export-too-large';
/** 503 type of a PDF refused because the renderer's queue is full (Retry-After is set). */
export const PDF_BUSY = 'urn:beh:problem:pdf-busy';

/**
 * GET /reports/export: the trainee table's filter, search and sort (no paging: every matching row,
 * up to EXPORT_MAX_ROWS) and the file format.
 */
export const reportExportQuerySchema = z
  .strictObject({
    ...filterShape,
    q: searchParam.optional(),
    sort: reportSortSchema.default('name'),
    dir: z.enum(['asc', 'desc']).default('asc'),
    format: z.enum(EXPORT_FORMATS),
  })
  .refine(periodOk, periodIssue);
export type ReportExportQuery = z.infer<typeof reportExportQuerySchema>;
