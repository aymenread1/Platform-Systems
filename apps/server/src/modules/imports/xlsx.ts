import ExcelJS, { type CellValue } from 'exceljs';
import { type Cell, FileError, FORMULA_CELL, type RawRecord } from './file-error.ts';
import { unzip } from './zip.ts';

// FR-07 XLSX reader. Before ExcelJS sees the file, zip.ts unpacks every entry for real within a
// 20 MiB budget (no trust in declared sizes, no ZIP64, no hidden entries). Then: a workbook part
// must exist; a VBA project or an Excel 4 macro sheet means a macro-enabled file (.xlsm renamed)
// and is refused; the worksheets' XML is counted, stopping at the first tag over the caps, so a
// file of tiny cells (1M empty cells fit in 5 MB) is refused before ExcelJS builds a model of it:
// at most 100,000 cells and 20,000 row elements over all sheets (5,000 data rows of 5 columns need
// 25,000 cells). ExcelJS's own memory is therefore bounded by the same caps. Only the first
// worksheet is read, as text. ExcelJS never evaluates a formula; a formula cell (whatever its
// cached result) refuses its row. Macros are never run: ExcelJS does not execute anything.

export const MAX_CELLS = 100_000;
export const MAX_SHEET_ROWS = 20_000;
const MACRO_PART = /(^|\/)vbaProject\.bin$|^xl\/macrosheets\//i;
const SHEET_PART = /^xl\/worksheets\/[^/]+\.xml$/i;
/** `<c ...>`, `<c>`, `<c/>`, with or without a namespace prefix (not `<col>`, `<cfRule>`). */
const CELL_TAG = /<(?:[A-Za-z_][\w.-]*:)?c[\s/>]/g;
const ROW_TAG = /<(?:[A-Za-z_][\w.-]*:)?row[\s/>]/g;

/** Occurrences of `re` in `text`, counting no further than `max` + 1. O(text). */
export function countUpTo(text: string, re: RegExp, max: number): number {
  const r = new RegExp(re.source, 'g');
  let n = 0;
  while (n <= max && r.exec(text)) n++;
  return n;
}

/** Refuses what is not a plain macro-free workbook within the size, cell and row caps. */
export function checkWorkbookZip(buf: Buffer): void {
  const files = unzip(buf);
  if (files.some((f) => MACRO_PART.test(f.name))) throw new FileError('macro');
  if (!files.some((f) => f.name === 'xl/workbook.xml')) throw new FileError('type');
  let cells = 0;
  let rows = 0;
  for (const f of files.filter((x) => SHEET_PART.test(x.name))) {
    const xml = f.data.toString('utf8');
    cells += countUpTo(xml, CELL_TAG, MAX_CELLS - cells);
    if (cells > MAX_CELLS) throw new FileError('too-many-cells');
    rows += countUpTo(xml, ROW_TAG, MAX_SHEET_ROWS - rows);
    if (rows > MAX_SHEET_ROWS) throw new FileError('too-many-rows');
  }
}

/** One cell as text; a formula cell is marked, never evaluated. O(cell length). */
export function cellText(v: CellValue): Cell {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if ('formula' in v || 'sharedFormula' in v) return FORMULA_CELL;
  if ('richText' in v) return v.richText.map((t) => t.text).join('');
  if ('error' in v) return String(v.error);
  return typeof v.text === 'string' ? v.text : '';
}

async function load(buf: Buffer): Promise<ExcelJS.Worksheet | undefined> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as unknown as ArrayBuffer);
  } catch {
    throw new FileError('malformed');
  }
  return wb.worksheets[0];
}

/** The first worksheet's non-blank rows (header included), at most `maxRecords`. O(cells). */
export async function parseXlsx(buf: Buffer, maxRecords: number): Promise<RawRecord[]> {
  checkWorkbookZip(buf);
  const ws = await load(buf);
  if (!ws) throw new FileError('malformed');
  if (ws.actualRowCount > maxRecords) throw new FileError('too-many-rows');
  const out: RawRecord[] = [];
  ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    const values = row.values as CellValue[];
    const cells: Cell[] = [];
    for (let c = 1; c < values.length; c++) cells.push(cellText(values[c]));
    if (cells.some((c) => c === FORMULA_CELL || c.trim() !== '')) {
      out.push({ row: rowNumber, cells });
    }
  });
  if (out.length > maxRecords) throw new FileError('too-many-rows');
  return out;
}
