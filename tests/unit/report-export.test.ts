// T-22 (FR-17) critical: the export files without a database — formula-injection escaping (table +
// property), numbers stay numbers, the workbook's sheets/headers/RTL views read back with ExcelJS,
// the PDF report's HTML (escaped, repeated header, empty state), the export query schema (format
// enum, filters, strictness) and PUBLIC_BASE_URL parsing.
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { EXPORT_FORMATS, reportExportQuerySchema } from '@beh/shared';
import ExcelJS from 'exceljs';
import fc from 'fast-check';
import { parsePublicBase } from '../../apps/server/src/config.ts';
import {
  COLUMNS,
  cells,
  type ExportDoc,
  safeText,
  stamp,
  totals,
  writeXlsx,
} from '../../apps/server/src/modules/reports/export.ts';
import { reportHtml } from '../../apps/server/src/modules/reports/export-pdf.ts';
import type { ExportRow } from '../../apps/server/src/modules/reports/repo.ts';

const row = (over: Partial<ExportRow> = {}): ExportRow => ({
  id: '00000000-0000-4000-8000-000000000001',
  full_name: 'سارة أحمد',
  email: 'sara@bank.sa',
  employee_no: 'E1',
  branch_name: 'فرع العليا',
  completion: 45.5,
  average: 71.3,
  before_level: 'B1',
  after_level: 'B2',
  low_completion: true,
  low_average: false,
  ...over,
});

const doc = (rows: ExportRow[]): ExportDoc => ({
  rows,
  filter: [
    ['الفرع', 'كل الفروع المتاحة'],
    ['الفترة', 'كل الفترات'],
    ['البحث', '=evil()'],
    ['الترتيب', 'الاسم (تصاعدي)'],
  ],
  generatedAt: new Date('2026-12-01T08:00:00Z'),
});

test('FR-17: formula injection — text starting with = + - @ tab CR gets a leading quote, nothing else', () => {
  const cases: Array<[string, string]> = [
    ["=cmd|' /C calc'!A0", "'=cmd|' /C calc'!A0"],
    ['+1', "'+1"],
    ['-2', "'-2"],
    ['@SUM(1)', "'@SUM(1)"],
    ['\tTAB', "'\tTAB"],
    ['\rCR', "'\rCR"],
    ['=HYPERLINK("http://x","y")', '\'=HYPERLINK("http://x","y")'],
    ['سارة', 'سارة'],
    ['a=b', 'a=b'],
    [' =x', ' =x'],
    ["'quoted", "'quoted"],
    ['', ''],
  ];
  for (const [input, want] of cases) assert.equal(safeText(input), want, JSON.stringify(input));
});

test('FR-17: property — escaped text never starts a formula and keeps the original after the quote', () => {
  fc.assert(
    fc.property(fc.string({ unit: 'grapheme', maxLength: 40 }), (s) => {
      const out = safeText(s);
      assert.ok(!/^[=+\-@\t\r]/.test(out));
      assert.equal(out === s ? s : out.slice(1), s);
    }),
    { numRuns: 500 },
  );
});

test('FR-17: cells — escaped text, numbers as numbers, blanks for no value, alert in words', () => {
  assert.deepEqual(cells(row({ full_name: '+1', employee_no: '-2', branch_name: '@b' })), [
    "'+1",
    'sara@bank.sa',
    "'-2",
    "'@b",
    45.5,
    71.3,
    'B1',
    'B2',
    'إكمال منخفض',
  ]);
  const none = cells(
    row({ employee_no: null, completion: null, average: null, after_level: null }),
  );
  assert.deepEqual([none[2], none[4], none[5], none[7]], [null, null, null, null]);
  assert.equal(
    cells(row({ low_completion: true, low_average: true }))[8],
    'إكمال منخفض، متوسط منخفض',
  );
  assert.equal(cells(row({ low_completion: false }))[8], '');
  assert.equal(cells(row()).length, COLUMNS.length);
});

test('FR-17: totals — empty rows give 0 and no means; means of the shown values, 1 decimal', () => {
  assert.deepEqual(totals([]), { trainees: 0, completion: null, average: null, laggards: 0 });
  const t = totals([
    row({ completion: 10, average: null, low_completion: true }),
    row({ completion: 20.5, average: 80, low_completion: false, low_average: false }),
    row({ completion: 33.3, average: 70.1, low_completion: false, low_average: true }),
  ]);
  assert.deepEqual(t, { trainees: 3, completion: 21.3, average: 75.1, laggards: 2 });
  assert.equal(stamp(new Date('2026-12-01T21:30:00Z')), '2026-12-02 00:30');
});

async function workbook(d: ExportDoc) {
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on('data', (c: Buffer) => chunks.push(c));
  await writeXlsx(d, out);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.concat(chunks) as unknown as ArrayBuffer);
  return wb;
}

test('FR-17: the workbook — summary + trainees sheets, Arabic headers, RTL, frozen header, no formulas', async () => {
  const names = ["=cmd|' /C calc'!A0", '+1', '-2', '@SUM(1)'];
  const wb = await workbook(doc(names.map((full_name) => row({ full_name }))));
  assert.deepEqual(
    wb.worksheets.map((w) => w.name),
    ['الملخص', 'المتدربون'],
  );
  const sum = wb.getWorksheet('الملخص') as ExcelJS.Worksheet;
  const sheet = wb.getWorksheet('المتدربون') as ExcelJS.Worksheet;
  for (const w of [sum, sheet]) assert.equal(w.views[0]?.rightToLeft, true);
  assert.equal(sheet.views[0]?.state, 'frozen');
  assert.deepEqual(
    (sheet.getRow(1).values as unknown[]).slice(1),
    COLUMNS.map((c) => c.label),
  );
  assert.equal(sheet.rowCount, 1 + names.length);
  for (const [i, name] of names.entries()) {
    const r = sheet.getRow(i + 2);
    assert.equal(r.getCell(1).value, `'${name}`);
    assert.equal(r.getCell(1).type, ExcelJS.ValueType.String);
    assert.equal(r.getCell(5).type, ExcelJS.ValueType.Number);
    assert.equal(r.getCell(5).value, 45.5);
  }
  sheet.eachRow((r) => {
    r.eachCell((c) => assert.notEqual(c.type, ExcelJS.ValueType.Formula));
  });
  const facts = new Map<string, unknown>();
  sum.eachRow((r) => {
    facts.set(String(r.getCell(1).value), r.getCell(2).value);
  });
  assert.equal(facts.get('عدد المتدربين'), 4);
  assert.equal(facts.get('البحث'), "'=evil()", 'filter text is escaped too');
  assert.equal(facts.get('متوسط الإكمال %'), 45.5);
});

test('FR-17: the workbook of no rows has the header only', async () => {
  const wb = await workbook(doc([]));
  assert.equal((wb.getWorksheet('المتدربون') as ExcelJS.Worksheet).rowCount, 1);
});

test('FR-17: the PDF report HTML — RTL, escaped values, a <thead> to repeat, empty state', () => {
  const html = reportHtml(
    doc([row({ full_name: '<script>alert(1)</script>', branch_name: 'a&b' })]),
  );
  assert.match(html, /<html lang="ar" dir="rtl">/);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('a&amp;b'));
  assert.ok(html.includes('<thead>'));
  assert.ok(html.includes('=evil()'), 'the filter is shown as typed (a PDF runs no formulas)');
  assert.ok(!/(src|href)="https?:/.test(html), 'nothing loaded from the network');
  assert.ok(!html.includes('sara@bank.sa'), 'no e-mail column in the printout');
  const empty = reportHtml(doc([]));
  assert.ok(empty.includes('لا يوجد متدربون يطابقون التصفية.'));
  const blanks = reportHtml(doc([row({ employee_no: null, completion: null, average: null })]));
  assert.ok(blanks.includes('<td>—</td>'));
});

test('FR-17: export query — format enum, the table filters, no paging, strict', () => {
  const ok = (q: Record<string, string>) => reportExportQuerySchema.safeParse(q).success;
  for (const f of EXPORT_FORMATS) assert.ok(ok({ format: f }));
  for (const f of ['csv', 'XLSX', 'Pdf', '', 'xlsx ', 'pdf,xlsx']) assert.ok(!ok({ format: f }), f);
  assert.ok(!ok({}), 'format is required');
  assert.ok(ok({ format: 'xlsx', q: 'سارة', sort: 'average', dir: 'desc' }));
  assert.ok(ok({ format: 'pdf', from: '2026-01-01', to: '2026-12-31' }));
  assert.ok(!ok({ format: 'pdf', from: '2026-01-01' }), 'half a period');
  assert.ok(!ok({ format: 'xlsx', page: '1' }), 'no paging in an export');
  assert.ok(!ok({ format: 'xlsx', sort: 'email' }));
  assert.ok(!ok({ format: 'xlsx', branch: 'x' }));
  assert.ok(!ok({ format: 'xlsx', q: 'a'.repeat(101) }));
});

test('FR-19: PUBLIC_BASE_URL — an origin, https in production, else the first APP_ORIGIN', () => {
  assert.equal(parsePublicBase(undefined, 'http://localhost:5173', false), 'http://localhost:5173');
  assert.equal(parsePublicBase('  ', 'https://a.sa', true), 'https://a.sa');
  assert.equal(parsePublicBase('https://hub.bank.sa', 'x', true), 'https://hub.bank.sa');
  for (const bad of ['https://hub.bank.sa/', 'hub.bank.sa', 'https://hub.bank.sa/verify']) {
    assert.throws(() => parsePublicBase(bad, 'x', false), /not an origin/);
  }
  assert.throws(() => parsePublicBase('http://hub.bank.sa', 'x', true), /https/);
  assert.equal(parsePublicBase(undefined, 'http://localhost:3101', true), 'http://localhost:3101');
  assert.equal(parsePublicBase('http://hub.bank.sa', 'x', false), 'http://hub.bank.sa');
});
