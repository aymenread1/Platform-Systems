import type { ImportFileError } from '@beh/shared';

/** The whole file is refused (422 with `urn:beh:problem:import-<code>`); nothing is stored. */
export class FileError extends Error {
  readonly code: ImportFileError;
  constructor(code: ImportFileError) {
    super(`import file: ${code}`);
    this.code = code;
    this.name = 'FileError';
  }
}

/** Marks an XLSX cell that holds a formula: never evaluated, the row is refused. */
export const FORMULA_CELL = Symbol('formula');
export type Cell = string | typeof FORMULA_CELL;

/** One non-blank record as read from the file; `row` is the spreadsheet row (header = 1). */
export interface RawRecord {
  row: number;
  cells: Cell[];
}
