import type { Writable } from 'node:stream';
import {
  exportMaxRows,
  FORMULA_START,
  periodBounds,
  type ReportExportQuery,
  type ReportSort,
} from '@beh/shared';
import ExcelJS from 'exceljs';
import type { TransactionSql } from 'postgres';
import type { Session } from '../auth/session.ts';
import * as repo from './repo.ts';
import { scope } from './service.ts';

// FR-17: the report the user is looking at (same filter, search, sort and scope as the trainee
// table) as a file. The rows are read once, in the caller's bank transaction; the file is built in
// memory and streamed — nothing is written to disk.

export interface ExportDoc {
  rows: repo.ExportRow[];
  /** The filter in words, for the summary sheet / report header (label, value). */
  filter: Array<[string, string]>;
  generatedAt: Date;
}

const SORT_NAMES: Readonly<Record<ReportSort, string>> = {
  name: 'الاسم',
  branch: 'الفرع',
  completion: 'الإكمال',
  average: 'المتوسط',
  before: 'المستوى قبل',
  after: 'المستوى بعد',
};

/**
 * The rows to export, or { tooLarge: the cap } when the filters match more trainees than the
 * format allows (XLSX 10,000; PDF 2,000: T-25). Two queries (scope, rows); O(n) for n ≤ cap + 1.
 */
export async function exportDoc(
  tx: TransactionSql,
  session: Session,
  q: ReportExportQuery,
  now: Date,
): Promise<ExportDoc | { tooLarge: number }> {
  const s = await scope(tx, session, q.branch);
  const max = exportMaxRows(q.format);
  const rows = await repo.exportRows(tx, s.ids, periodBounds(q), q, max + 1);
  if (rows.length > max) return { tooLarge: max };
  const branch = s.branches.find((b) => b.id === q.branch)?.name ?? 'كل الفروع المتاحة';
  const filter: Array<[string, string]> = [
    ['الفرع', branch],
    ['الفترة', q.from && q.to ? `${q.from} — ${q.to}` : 'كل الفترات'],
    ['البحث', q.q ? q.q : '—'],
    ['الترتيب', `${SORT_NAMES[q.sort]} (${q.dir === 'asc' ? 'تصاعدي' : 'تنازلي'})`],
  ];
  return { rows, filter, generatedAt: now };
}

/** Text a spreadsheet would run as a formula (= + - @ tab CR) gets a leading `'`. O(n). */
export const safeText = (s: string): string => (FORMULA_START.test(s) ? `'${s}` : s);

const mean = (xs: number[]) =>
  xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null;

/** Headline numbers of the exported rows (means of the rounded values shown). O(n). */
export function totals(rows: readonly repo.ExportRow[]) {
  const values = (k: 'completion' | 'average') =>
    rows.flatMap((r) => (r[k] === null ? [] : [r[k]]));
  return {
    trainees: rows.length,
    completion: mean(values('completion')),
    average: mean(values('average')),
    laggards: rows.filter((r) => r.low_completion || r.low_average).length,
  };
}

/** Riyadh date and time of generation, «2026-12-01 11:00». O(1). */
export const stamp = (d: Date) =>
  new Date(d.getTime() + 3 * 3_600_000).toISOString().slice(0, 16).replace('T', ' ');

/** The alert reasons in words (same thresholds as the dashboard). O(1). */
export function alertText(r: repo.ExportRow): string {
  const out: string[] = [];
  if (r.low_completion) out.push('إكمال منخفض');
  if (r.low_average) out.push('متوسط منخفض');
  return out.join('، ');
}

export const COLUMNS: ReadonlyArray<{ label: string; width: number; numeric?: true }> = [
  { label: 'الاسم', width: 30 },
  { label: 'البريد الإلكتروني', width: 32 },
  { label: 'الرقم الوظيفي', width: 14 },
  { label: 'الفرع', width: 22 },
  { label: 'الإكمال %', width: 11, numeric: true },
  { label: 'المتوسط %', width: 11, numeric: true },
  { label: 'المستوى قبل', width: 12 },
  { label: 'المستوى بعد', width: 12 },
  { label: 'تنبيه', width: 24 },
];

/** One row's cells in COLUMNS order: escaped text, real numbers (blank when not measured). */
export function cells(r: repo.ExportRow): Array<string | number | null> {
  return [
    safeText(r.full_name),
    safeText(r.email),
    r.employee_no === null ? null : safeText(r.employee_no),
    safeText(r.branch_name),
    r.completion,
    r.average,
    r.before_level,
    r.after_level,
    alertText(r),
  ];
}

function summaryRows(d: ExportDoc): Array<[string, string | number | null]> {
  const t = totals(d.rows);
  return [
    ['تقرير المتدربين — Banking English Hub', null],
    ['تاريخ التوليد (توقيت الرياض)', stamp(d.generatedAt)],
    ...d.filter.map(([k, v]): [string, string] => [k, safeText(v)]),
    ['عدد المتدربين', t.trainees],
    ['متوسط الإكمال %', t.completion],
    ['متوسط الدرجات %', t.average],
    ['المتأخرون', t.laggards],
  ];
}

/**
 * Writes the workbook to `out` with ExcelJS's streaming writer: a summary sheet and the trainees
 * sheet, Arabic headers, right-to-left views, numbers as numbers. O(n) for n rows.
 */
export async function writeXlsx(d: ExportDoc, out: Writable): Promise<void> {
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: out, useStyles: true });
  wb.creator = 'Banking English Hub';
  wb.created = d.generatedAt;
  const sum = wb.addWorksheet('الملخص', { views: [{ rightToLeft: true }] });
  sum.columns = [{ width: 34 }, { width: 44 }];
  for (const [i, values] of summaryRows(d).entries()) {
    const row = sum.addRow(values);
    row.font = { bold: true, size: i === 0 ? 13 : 11 };
    row.getCell(2).font = { bold: i === 0, size: 11 };
    row.commit();
  }
  await sum.commit();
  const sheet = wb.addWorksheet('المتدربون', {
    views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }],
  });
  sheet.columns = COLUMNS.map((c) => ({
    header: c.label,
    width: c.width,
    ...(c.numeric ? { style: { numFmt: '0.0' } } : {}),
  }));
  const head = sheet.getRow(1);
  head.font = { bold: true };
  head.commit();
  for (const r of d.rows) sheet.addRow(cells(r)).commit();
  await sheet.commit();
  await wb.commit();
}
