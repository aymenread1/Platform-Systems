import {
  LAGGARD_AVERAGE,
  LAGGARD_COMPLETION,
  type LevelCounts,
  periodOk,
  REPORT_PAGE_DEFAULT,
  REPORT_QUERY_MAX,
  type ReportSort,
  type ReportSummary,
  reportSummarySchema,
  type TraineePage,
  traineePageSchema,
} from '@beh/shared';
import { call, type FetchLike } from './api.ts';
import type { Outcome } from './auth.ts';

// FR-15 / FR-16 clients. The server computes every measure and checks every scope; the UI only
// builds the query, validates the period early and formats what comes back.

export interface ReportFilter {
  branch: string;
  from: string;
  to: string;
}
export const NO_REPORT_FILTER: ReportFilter = { branch: '', from: '', to: '' };

export interface TableState {
  q: string;
  sort: ReportSort;
  dir: 'asc' | 'desc';
  page: number;
  pageSize: number;
}
export const FIRST_TABLE: TableState = {
  q: '',
  sort: 'name',
  dir: 'asc',
  page: 1,
  pageSize: REPORT_PAGE_DEFAULT,
};

/** «» when the period is usable, else what is wrong with it (checked again by the server). O(1). */
export function periodError(f: ReportFilter): string {
  const period = { from: f.from || undefined, to: f.to || undefined };
  if (periodOk(period)) return '';
  if (!period.from || !period.to) return 'اختر تاريخي البداية والنهاية معًا، أو اتركهما فارغين.';
  return 'يجب أن تسبق البداية النهاية، وألا تزيد الفترة على 366 يومًا.';
}

/** The query string of a summary (empty filters are left out). O(fields). */
export function filterParams(f: ReportFilter): URLSearchParams {
  const p = new URLSearchParams();
  if (f.branch) p.set('branch', f.branch);
  if (f.from && f.to) {
    p.set('from', f.from);
    p.set('to', f.to);
  }
  return p;
}

/** The trainee table's query string: the filter plus search, sort and page. O(fields). */
export function tableParams(f: ReportFilter, t: TableState): string {
  const p = filterParams(f);
  const q = t.q.trim().slice(0, REPORT_QUERY_MAX);
  if (q) p.set('q', q);
  p.set('sort', t.sort);
  p.set('dir', t.dir);
  p.set('page', String(t.page));
  p.set('page_size', String(t.pageSize));
  return p.toString();
}

const withQuery = (path: string, qs: string) => (qs ? `${path}?${qs}` : path);

export const loadSummary = (
  f: ReportFilter,
  fetchImpl?: FetchLike,
): Promise<Outcome<ReportSummary>> =>
  call(
    withQuery('/reports/summary', filterParams(f).toString()),
    reportSummarySchema,
    {},
    fetchImpl,
  );

export const loadTrainees = (
  f: ReportFilter,
  t: TableState,
  fetchImpl?: FetchLike,
): Promise<Outcome<TraineePage>> =>
  call(`/reports/trainees?${tableParams(f, t)}`, traineePageSchema, {}, fetchImpl);

/**
 * A percentage inside Arabic text, isolated left-to-right (U+2066 … U+2069) so it reads «45.5%»
 * and not «%45.5». O(1).
 */
export const pct = (n: number) => `\u2066${n}%\u2069`;

/** «45.5%», or «—» when there is nothing to measure. O(1). */
export const pctText = (n: number | null) => (n === null ? '—' : pct(n));

/** Clicking a column: a new column sorts ascending; the same column flips its direction. O(1). */
export function nextSort(t: TableState, sort: ReportSort): TableState {
  const dir = t.sort === sort && t.dir === 'asc' ? 'desc' : 'asc';
  return { ...t, sort, dir, page: 1 };
}

export const LEVEL_ROWS: ReadonlyArray<[keyof LevelCounts, string]> = [
  ['A2', 'A2'],
  ['B1', 'B1'],
  ['B2', 'B2'],
  ['C1', 'C1'],
  ['none', 'بلا نتيجة'],
];

/** Bar length as a percent of the largest count (0 when every count is 0, never NaN). O(1). */
export const barPercent = (count: number, max: number) =>
  max <= 0 ? 0 : Math.round((count / max) * 100);

/** The alert reasons of a laggard, in words. O(1). */
export function reasons(x: { lowCompletion: boolean; lowAverage: boolean }): string[] {
  const out: string[] = [];
  if (x.lowCompletion) out.push(`إكمال أقل من ${pct(LAGGARD_COMPLETION)}`);
  if (x.lowAverage) out.push(`متوسط أقل من ${pct(LAGGARD_AVERAGE)}`);
  return out;
}

/** Number of pages for `total` rows (at least 1). O(1). */
export const pageCount = (total: number, size: number) => Math.max(1, Math.ceil(total / size));
