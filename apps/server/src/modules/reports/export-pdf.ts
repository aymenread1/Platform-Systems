import { BRAND as B, esc, fontFaces } from '../../pdf/html.ts';
import { alertText, type ExportDoc, stamp, totals } from './export.ts';
import type { ExportRow } from './repo.ts';

// FR-17: the trainee report as an Arabic right-to-left A4 landscape document. The table header is
// a <thead>, which Chromium repeats at the top of every printed page; the renderer prints
// «page / pages» in the bottom margin. Every value is HTML-escaped (no formula risk in a PDF).
// Kept lean for speed (10,000 rows ≈ 330 pages): plain cells in one font (switching fonts per cell
// costs ~20%), column-level styles, and no e-mail
// column (the workbook has it; a printout carries the least personal data that identifies a row).

const CSS = `
@page{size:A4 landscape;margin:12mm 10mm 14mm}
*{box-sizing:border-box}
body{margin:0;font-family:${B.ar};color:${B.ink};font-size:8pt;text-rendering:optimizeSpeed;-webkit-print-color-adjust:exact;print-color-adjust:exact}
h1{font-size:14pt;color:${B.purple};margin:0 0 1mm}
.meta{display:flex;flex-wrap:wrap;gap:1mm 7mm;margin:0 0 3mm;padding:2mm 3mm;background:${B.lav};border-radius:2mm}
.n{font-family:${B.en};direction:ltr;unicode-bidi:isolate}
table{width:100%;border-collapse:collapse;table-layout:fixed}
thead{display:table-header-group}
th{background:${B.purple};color:#fff;font-weight:700;text-align:start;padding:1.2mm 1.5mm}
td{padding:.7mm 1.5mm;border-bottom:.2mm solid ${B.line};overflow-wrap:anywhere}
td:nth-child(2),td:nth-child(n+4):nth-child(-n+7){unicode-bidi:isolate}
.empty{padding:8mm;text-align:center;color:${B.muted}}
`;

const PDF_COLUMNS: ReadonlyArray<[label: string, width: number]> = [
  ['الاسم', 24],
  ['الرقم الوظيفي', 10],
  ['الفرع', 16],
  ['الإكمال %', 8],
  ['المتوسط %', 8],
  ['المستوى قبل', 8],
  ['المستوى بعد', 8],
  ['تنبيه', 18],
];

const num = (n: number | null) => (n === null ? '—' : n.toFixed(1));
const pct = (n: number | null) => (n === null ? '—' : `<span class="n">${num(n)}%</span>`);

/** One table row. O(1) per row (bounded text). */
function row(r: ExportRow): string {
  return `<tr><td>${esc(r.full_name)}</td><td>${esc(r.employee_no ?? '—')}</td><td>${esc(r.branch_name)}</td><td>${num(r.completion)}</td><td>${num(r.average)}</td><td>${esc(r.before_level ?? '—')}</td><td>${esc(r.after_level ?? '—')}</td><td>${alertText(r) || '—'}</td></tr>`;
}

/** The whole document. O(n) for n rows (strings joined once). */
export function reportHtml(d: ExportDoc): string {
  const t = totals(d.rows);
  const facts: Array<[string, string]> = [
    ...d.filter.map(([k, v]): [string, string] => [k, esc(v)]),
    ['عدد المتدربين', `<span class="n">${t.trainees}</span>`],
    ['متوسط الإكمال', pct(t.completion)],
    ['متوسط الدرجات', pct(t.average)],
    ['المتأخرون', `<span class="n">${t.laggards}</span>`],
    ['تاريخ التوليد', `<span class="n">${stamp(d.generatedAt)}</span>`],
  ];
  const meta = facts.map(([k, v]) => `<span><b>${k}:</b> ${v}</span>`).join('');
  const cols = PDF_COLUMNS.map(([, w]) => `<col style="width:${w}%">`).join('');
  const head = PDF_COLUMNS.map(([label]) => `<th scope="col">${label}</th>`).join('');
  const body = d.rows.length
    ? d.rows.map(row).join('')
    : `<tr><td class="empty" colspan="${PDF_COLUMNS.length}">لا يوجد متدربون يطابقون التصفية.</td></tr>`;
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<title>تقرير المتدربين</title><style>${fontFaces()}${CSS}</style></head><body>
<h1>تقرير المتدربين</h1><div class="meta">${meta}</div>
<table><colgroup>${cols}</colgroup><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>
</body></html>`;
}
