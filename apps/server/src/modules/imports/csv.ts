import { FileError, type RawRecord } from './file-error.ts';

// FR-07 CSV reader (RFC 4180, comma-separated), one pass over the text, O(n):
// - a field is quoted ("...", with "" for a quote, commas and line breaks allowed inside) or
//   unquoted (a stray quote inside an unquoted field is kept as text);
// - records end with CRLF, LF or a lone CR; a record's row number is the line it starts on, so
//   it matches what a spreadsheet shows even when a quoted cell spans lines;
// - an unterminated quote, or text after a closing quote, makes the whole file malformed;
// - a record whose cells are all blank (a blank line, or ",,,," that Excel leaves behind) is
//   skipped; reading stops with too-many-rows as soon as `maxRecords` is passed.

type State = 'start' | 'plain' | 'quoted' | 'closed';

class Reader {
  readonly out: RawRecord[] = [];
  private cells: string[] = [];
  private field = '';
  private line = 1;
  private recordLine = 1;
  private readonly maxRecords: number;
  constructor(maxRecords: number) {
    this.maxRecords = maxRecords;
  }

  endField(): void {
    this.cells.push(this.field);
    this.field = '';
  }

  endRecord(): void {
    this.endField();
    if (this.cells.some((c) => c.trim() !== '')) {
      if (this.out.length === this.maxRecords) throw new FileError('too-many-rows');
      this.out.push({ row: this.recordLine, cells: this.cells });
    }
    this.cells = [];
  }

  newline(): void {
    this.line++;
  }

  startRecord(): void {
    this.recordLine = this.line;
  }

  add(c: string): void {
    this.field += c;
  }
}

/** Length of the line break at `i` (2 for CRLF, 1 for LF or CR, 0 for none). O(1). */
function breakAt(text: string, i: number): number {
  const c = text[i];
  if (c === '\r') return text[i + 1] === '\n' ? 2 : 1;
  return c === '\n' ? 1 : 0;
}

/** Parses CSV text into records of raw cells (header included). See the rules above. */
export function parseCsv(text: string, maxRecords: number): RawRecord[] {
  const r = new Reader(maxRecords);
  let state: State = 'start';
  let atRecordStart = true;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (atRecordStart) {
      r.startRecord();
      atRecordStart = false;
    }
    const br = breakAt(text, i);
    if (state === 'quoted') {
      if (c === '"' && text[i + 1] === '"') {
        r.add('"');
        i++;
      } else if (c === '"') {
        state = 'closed';
      } else if (br > 0) {
        r.add('\n');
        r.newline();
        i += br - 1;
      } else {
        r.add(c);
      }
      continue;
    }
    if (br > 0 || c === ',') {
      if (br > 0) {
        r.endRecord();
        r.newline();
        i += br - 1;
        atRecordStart = true;
      } else {
        r.endField();
      }
      state = 'start';
      continue;
    }
    if (state === 'closed') throw new FileError('malformed');
    if (state === 'start' && c === '"') {
      state = 'quoted';
      continue;
    }
    r.add(c);
    state = 'plain';
  }
  if (state === 'quoted') throw new FileError('malformed');
  if (!atRecordStart) r.endRecord();
  return r.out;
}
