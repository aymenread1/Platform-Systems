// T-15 / FR-07 (critical): the CSV reader and the whole-file checks without a database —
// equivalence classes of line endings, quoting and encodings, BVA on the record limit, a decision
// table for type detection (extension × content) and the header, and a fast-check round trip.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IMPORT_COLUMNS, IMPORT_MAX_ROWS } from '@beh/shared';
import fc from 'fast-check';
import { parseCsv } from '../../apps/server/src/modules/imports/csv.ts';
import {
  type Cell,
  FileError,
  FORMULA_CELL,
} from '../../apps/server/src/modules/imports/file-error.ts';
import {
  byColumn,
  decodeCsv,
  fileKind,
  headerIndex,
  parseFile,
} from '../../apps/server/src/modules/imports/parse.ts';

const fails = (fn: () => unknown, code: string) =>
  assert.throws(fn, (e: unknown) => e instanceof FileError && e.code === code);
const rejects = (p: Promise<unknown>, code: string) =>
  assert.rejects(p, (e: unknown) => e instanceof FileError && e.code === code);
const cells = (text: string) => parseCsv(text, 100).map((r) => r.cells);
const rows = (text: string) => parseCsv(text, 100).map((r) => r.row);

test('FR-07: CSV line endings — CRLF, LF, lone CR and a missing last break read alike', () => {
  for (const text of ['a,b\r\nc,d\r\n', 'a,b\nc,d\n', 'a,b\rc,d\r', 'a,b\nc,d']) {
    assert.deepEqual(cells(text), [
      ['a', 'b'],
      ['c', 'd'],
    ]);
  }
});

test('FR-07: CSV quoting (RFC 4180) — commas, quotes and line breaks inside quotes', () => {
  const table: Array<[string, string[][]]> = [
    ['"a,b",c', [['a,b', 'c']]],
    ['"say ""hi""",x', [['say "hi"', 'x']]],
    ['"line1\r\nline2",x', [['line1\nline2', 'x']]],
    ['"line1\nline2",x', [['line1\nline2', 'x']]],
    ['"",x', [['', 'x']]],
    ['a"b,c', [['a"b', 'c']]],
    [',,x', [['', '', 'x']]],
    ['x,', [['x', '']]],
  ];
  for (const [text, want] of table) assert.deepEqual(cells(text), want, text);
});

test('FR-07: CSV row numbers — the line a record starts on (quoted breaks counted)', () => {
  assert.deepEqual(rows('h\n"a\nb"\nc\n\nd'), [1, 2, 4, 6]);
});

test('FR-07: CSV blank records — empty lines and all-blank cells are skipped', () => {
  assert.deepEqual(cells('a\n\n , ,\n,,,,\r\n\r\nb'), [['a'], ['b']]);
  assert.deepEqual(cells(''), []);
  assert.deepEqual(cells('\n\r\n'), []);
});

test('FR-07: CSV malformed — unterminated quote or text after a closing quote', () => {
  fails(() => parseCsv('"abc', 10), 'malformed');
  fails(() => parseCsv('a,"b\nc', 10), 'malformed');
  fails(() => parseCsv('"ab"c,d', 10), 'malformed');
});

test('FR-07: CSV record limit — BVA max−1, max, max+1 records', () => {
  const text = (n: number) => Array.from({ length: n }, (_, i) => `r${i}`).join('\n');
  assert.equal(parseCsv(text(9), 10).length, 9);
  assert.equal(parseCsv(text(10), 10).length, 10);
  fails(() => parseCsv(text(11), 10), 'too-many-rows');
});

test('FR-07: CSV round trip — any cells, quoted as RFC 4180, read back unchanged (fast-check)', () => {
  const quote = (s: string) => `"${s.replace(/"/g, '""')}"`;
  const cell = fc.string({ maxLength: 12 }).map((s) => s.replace(/\r\n?/g, '\n'));
  const record = fc
    .array(cell, { minLength: 1, maxLength: 5 })
    .filter((r) => r.some((c) => c.trim() !== ''));
  fc.assert(
    fc.property(fc.array(record, { maxLength: 20 }), fc.constantFrom('\n', '\r\n'), (recs, eol) => {
      const text = recs.map((r) => r.map(quote).join(',')).join(eol);
      assert.deepEqual(cells(text), recs);
    }),
    { numRuns: 200 },
  );
});

test('FR-07: decode — UTF-8 with or without BOM; invalid UTF-8, UTF-16 and NUL refused', () => {
  const plain = Buffer.from('full_name\nسارة', 'utf8');
  assert.equal(decodeCsv(plain), 'full_name\nسارة');
  assert.equal(
    decodeCsv(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), plain])),
    'full_name\nسارة',
  );
  fails(() => decodeCsv(Buffer.from([0x61, 0xff, 0x62])), 'encoding');
  fails(() => decodeCsv(Buffer.from('﻿ab', 'utf16le')), 'encoding');
  fails(() => decodeCsv(Buffer.from('a\0b')), 'encoding');
});

test('FR-07: type decision table — extension × content (zip or not)', () => {
  const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]);
  const text = Buffer.from('full_name');
  const table: Array<[string, Buffer, string]> = [
    ['users.csv', text, 'csv'],
    ['USERS.CSV', text, 'csv'],
    ['users.xlsx', zip, 'xlsx'],
    ['users.csv', zip, 'type'], // an xlsx renamed .csv
    ['users.xlsx', text, 'type'], // a csv renamed .xlsx
    ['users.xlsm', zip, 'macro'],
    ['users.xls', zip, 'type'],
    ['users.txt', text, 'type'],
    ['users', text, 'type'],
    ['users.csv.exe', text, 'type'],
  ];
  for (const [name, buf, want] of table) {
    if (want === 'csv' || want === 'xlsx') assert.equal(fileKind(name, buf), want, name);
    else fails(() => fileKind(name, buf), want);
  }
});

test('FR-07: header — any order, case and spaces ignored; missing, unknown, twice refused', () => {
  const good = [' Email ', 'FULL_NAME', 'role', 'branch', 'employee_no', ''];
  const idx = headerIndex(good);
  assert.equal(idx.get('email'), 0);
  assert.equal(idx.get('full_name'), 1);
  const bads: Cell[][] = [
    ['full_name', 'email', 'role', 'branch'],
    [...IMPORT_COLUMNS, 'notes'],
    [...IMPORT_COLUMNS, 'email'],
    ['الاسم', 'email', 'role', 'branch', 'employee_no'],
    ['full name', 'email', 'role', 'branch', 'employee_no'],
    [FORMULA_CELL, 'email', 'role', 'branch', 'employee_no'],
  ];
  for (const bad of bads) fails(() => headerIndex(bad), 'header');
});

test('FR-07: rows by column — short rows padded, text in an extra column flagged', () => {
  const head = { row: 1, cells: ['email', 'full_name', 'role', 'branch', 'employee_no'] };
  const out = byColumn([
    head,
    { row: 2, cells: ['a@b.sa', 'سارة'] },
    { row: 3, cells: ['a@b.sa', 'سارة', 'trainee', 'x', '1', ' ', ''] },
    { row: 4, cells: ['a@b.sa', 'سارة', 'trainee', 'x', '1', 'extra'] },
  ]);
  assert.deepEqual(out[0]?.cells, {
    email: 'a@b.sa',
    full_name: 'سارة',
    role: '',
    branch: '',
    employee_no: '',
  });
  assert.deepEqual(
    out.map((r) => r.extra),
    [false, false, true],
  );
  fails(() => byColumn([]), 'empty');
  fails(() => byColumn([head]), 'no-rows');
});

test('FR-07: parseFile — empty, header only, wrong header, BOM + CRLF, 5,000 / 5,001 rows', async () => {
  const header = IMPORT_COLUMNS.join(',');
  await rejects(parseFile('a.csv', Buffer.alloc(0)), 'empty');
  await rejects(parseFile('a.csv', Buffer.from('\n\n')), 'empty');
  await rejects(parseFile('a.csv', Buffer.from(`${header}\r\n`)), 'no-rows');
  await rejects(parseFile('a.csv', Buffer.from('name,mail\nx,y')), 'header');
  const line = 'سارة,s@x.sa,trainee,فرع,1';
  const bom = Buffer.from(`﻿${header}\r\n${line}\r\n`, 'utf8');
  const [row] = await parseFile('a.csv', bom);
  assert.equal(row?.cells.full_name, 'سارة');
  assert.equal(row?.row, 2);
  const many = (n: number) => Buffer.from([header, ...Array(n).fill(line)].join('\n'));
  assert.equal((await parseFile('a.csv', many(IMPORT_MAX_ROWS - 1))).length, IMPORT_MAX_ROWS - 1);
  assert.equal((await parseFile('a.csv', many(IMPORT_MAX_ROWS))).length, IMPORT_MAX_ROWS);
  await rejects(parseFile('a.csv', many(IMPORT_MAX_ROWS + 1)), 'too-many-rows');
});
