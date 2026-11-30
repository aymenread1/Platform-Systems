import { IMPORT_COLUMNS, IMPORT_MAX_ROWS, type ImportColumn } from '@beh/shared';
import { parseCsv } from './csv.ts';
import { type Cell, FileError, FORMULA_CELL, type RawRecord } from './file-error.ts';
import { parseXlsx } from './xlsx.ts';

// FR-07 whole-file checks, before any row is looked at:
// - type by extension AND content: .xlsx must be a zip, .csv must not be one; .xlsm (or any
//   other extension) is refused; a macro inside a renamed .xlsx is found by xlsx.ts;
// - CSV must be valid UTF-8 (a BOM is dropped) with no NUL byte (a binary file renamed .csv);
// - header (first non-blank row): the five English column names, any order, case and spaces
//   ignored, each exactly once; blank header cells are ignored; any other name refuses the file;
// - 1 to 5,000 data rows (blank rows are not counted).

export type FileKind = 'csv' | 'xlsx';

/** The file's kind from its name and first bytes. O(1). */
export function fileKind(filename: string, buf: Buffer): FileKind {
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(filename)?.[1]?.toLowerCase();
  if (ext === 'xlsm') throw new FileError('macro');
  const zip = buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50;
  if (ext === 'xlsx' && zip) return 'xlsx';
  if (ext === 'csv' && !zip) return 'csv';
  throw new FileError('type');
}

/** UTF-8 text without BOM; anything else is an encoding error. O(n). */
export function decodeCsv(buf: Buffer): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw new FileError('encoding');
  }
  if (text.includes('\0')) throw new FileError('encoding');
  return text;
}

/** One data row by column name; `extra` when a cell outside the five columns has text. */
export interface ImportRecord {
  row: number;
  cells: Record<ImportColumn, Cell>;
  extra: boolean;
}

const isBlank = (c: Cell | undefined) => c === undefined || (c !== FORMULA_CELL && c.trim() === '');

/** Column index of each required name; throws `header` unless all five appear once. O(cols). */
export function headerIndex(head: readonly Cell[]): Map<ImportColumn, number> {
  const index = new Map<ImportColumn, number>();
  const known = new Set<string>(IMPORT_COLUMNS);
  head.forEach((c, i) => {
    if (isBlank(c)) return;
    const name = c === FORMULA_CELL ? '' : c.trim().toLowerCase();
    if (!known.has(name) || index.has(name as ImportColumn)) throw new FileError('header');
    index.set(name as ImportColumn, i);
  });
  if (index.size !== IMPORT_COLUMNS.length) throw new FileError('header');
  return index;
}

/** Rows keyed by column (header removed). O(cells). */
export function byColumn(records: readonly RawRecord[]): ImportRecord[] {
  const [head, ...rest] = records;
  if (!head) throw new FileError('empty');
  const index = headerIndex(head.cells);
  if (rest.length === 0) throw new FileError('no-rows');
  const used = new Set(index.values());
  return rest.map((r) => {
    const cells = {} as Record<ImportColumn, Cell>;
    for (const [name, i] of index) cells[name] = r.cells[i] ?? '';
    const extra = r.cells.some((c, i) => !used.has(i) && !isBlank(c));
    return { row: r.row, cells, extra };
  });
}

/** Reads an uploaded file into rows, or throws a FileError for the whole file. O(n). */
export async function parseFile(filename: string, buf: Buffer): Promise<ImportRecord[]> {
  if (buf.length === 0) throw new FileError('empty');
  const max = IMPORT_MAX_ROWS + 1;
  const kind = fileKind(filename, buf);
  const records = kind === 'csv' ? parseCsv(decodeCsv(buf), max) : await parseXlsx(buf, max);
  return byColumn(records);
}
