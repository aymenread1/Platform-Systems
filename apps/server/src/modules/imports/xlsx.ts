import ExcelJS, { type CellValue } from 'exceljs';
import { type Cell, FileError, FORMULA_CELL, type RawRecord } from './file-error.ts';

// FR-07 XLSX reader. Before ExcelJS sees the file, the zip's central directory is read (names and
// sizes are stored uncompressed): a workbook part must exist; a VBA project or an Excel 4 macro
// sheet means a macro-enabled file (.xlsm renamed) and is refused; more than 100 MiB unpacked is
// a zip bomb and is refused. Only the first worksheet is read, as text. ExcelJS never evaluates a
// formula; a formula cell (whatever its cached result) refuses its row, so no value computed by
// the file's author is ever imported. Macros are never run: ExcelJS does not execute anything.

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const MAX_UNPACKED = 100 * 1024 * 1024;
const MACRO_PART = /(^|\/)vbaProject\.bin$|^xl\/macrosheets\//i;

/** Names of the zip's entries and their total unpacked size. O(entries). */
export function zipEntries(buf: Buffer): { names: string[]; unpacked: number } {
  const min = Math.max(0, buf.length - 22 - 0xffff);
  let end = -1;
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new FileError('malformed');
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const names: string[] = [];
  let unpacked = 0;
  for (let k = 0; k < count; k++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL) throw new FileError('malformed');
    unpacked += buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const skip = nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    names.push(buf.toString('utf8', p + 46, p + 46 + nameLen));
    p += 46 + skip;
  }
  return { names, unpacked };
}

/** Refuses what is not a plain macro-free workbook of a sane unpacked size. O(entries). */
export function checkWorkbookZip(buf: Buffer): void {
  const { names, unpacked } = zipEntries(buf);
  if (names.some((n) => MACRO_PART.test(n))) throw new FileError('macro');
  if (!names.includes('xl/workbook.xml')) throw new FileError('type');
  if (unpacked > MAX_UNPACKED) throw new FileError('malformed');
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
