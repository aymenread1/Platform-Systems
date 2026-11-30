// T-15 / FR-07 (critical): the XLSX reader — cell types as text, formula cells marked (never
// evaluated, cached result ignored), first sheet only, blank rows skipped, BVA on the row limit,
// and refused files: macro-enabled (VBA or Excel 4 macro sheet), no workbook part, zip bomb,
// corrupt zip, garbage behind a zip signature.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FileError, FORMULA_CELL } from '../../apps/server/src/modules/imports/file-error.ts';
import { parseFile } from '../../apps/server/src/modules/imports/parse.ts';
import { cellText, parseXlsx, zipEntries } from '../../apps/server/src/modules/imports/xlsx.ts';
import { HEADER, workbook, zip } from './import-fixtures.ts';

const rejects = (p: Promise<unknown>, code: string) =>
  assert.rejects(p, (e: unknown) => e instanceof FileError && e.code === code);

test('FR-07: XLSX cell types — equivalence classes read as text', () => {
  const table: Array<[Parameters<typeof cellText>[0], string | symbol]> = [
    [null, ''],
    [undefined, ''],
    ['سارة', 'سارة'],
    [10234, '10234'],
    [true, 'TRUE'],
    [false, 'FALSE'],
    [new Date('2026-01-31T00:00:00Z'), '2026-01-31'],
    [{ richText: [{ text: 'Sa' }, { text: 'ra' }] }, 'Sara'],
    [{ text: 'a@b.sa', hyperlink: 'mailto:a@b.sa' }, 'a@b.sa'],
    [{ error: '#N/A' }, '#N/A'],
    [{ formula: 'A1&"x"', result: 'cached' }, FORMULA_CELL],
    [{ sharedFormula: 'A2', result: 7 }, FORMULA_CELL],
  ];
  for (const [value, want] of table) assert.equal(cellText(value), want, String(want));
});

test('FR-07: XLSX good file — first sheet only, numbers as text, blank rows skipped', async () => {
  const buf = await workbook(
    [HEADER, ['سارة أحمد', 's@x.sa', 'trainee', 'فرع', 10234], [], ['=1+1', 'b@x.sa', 'manager']],
    [HEADER, ['ignored', 'i@x.sa', 'trainee', 'x', '1']],
  );
  const rows = await parseFile('users.xlsx', buf);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    row: 2,
    extra: false,
    cells: {
      full_name: 'سارة أحمد',
      email: 's@x.sa',
      role: 'trainee',
      branch: 'فرع',
      employee_no: '10234',
    },
  });
  // Text that starts with "=" typed as text is text, not a formula.
  assert.equal(rows[1]?.cells.full_name, '=1+1');
  assert.equal(rows[1]?.row, 4);
});

test('FR-07: XLSX formula cell — marked, its cached result never used', async () => {
  const buf = await workbook([
    HEADER,
    [{ formula: '"Sa"&"ra"', result: 'Sara' }, 's@x.sa', 'trainee', 'فرع', ''],
  ]);
  const [, row] = await parseXlsx(buf, 10);
  assert.equal(row?.cells[0], FORMULA_CELL);
});

test('FR-07: XLSX row limit — BVA max−1, max, max+1 records', async () => {
  const buf = (n: number) => workbook(Array.from({ length: n }, (_, i) => [`r${i}`]));
  assert.equal((await parseXlsx(await buf(4), 5)).length, 4);
  assert.equal((await parseXlsx(await buf(5), 5)).length, 5);
  await rejects(parseXlsx(await buf(6), 5), 'too-many-rows');
});

test('FR-07: XLSX refused — macro-enabled, renamed, no workbook, bomb, corrupt', async () => {
  const wbXml = ['xl/workbook.xml', '<workbook/>'] as [string, string];
  await rejects(parseFile('u.xlsx', zip([wbXml, ['xl/vbaProject.bin', 'VBA']])), 'macro');
  await rejects(parseFile('u.xlsx', zip([wbXml, ['xl/macrosheets/sheet1.xml', 'x']])), 'macro');
  await rejects(parseFile('u.xlsm', await workbook([HEADER])), 'macro');
  await rejects(parseFile('u.xlsx', zip([['word/document.xml', '<w/>']])), 'type');
  await rejects(parseFile('u.xlsx', zip([wbXml], 200 * 1024 * 1024)), 'malformed');
  await rejects(parseFile('u.xlsx', zip([wbXml, ['[Content_Types].xml', 'not xml']])), 'malformed');
  await rejects(
    parseFile('u.xlsx', Buffer.from('PK\x03\x04garbage-without-directory')),
    'malformed',
  );
  // Directory fine, contents not: ExcelJS's own failure is a malformed file too.
  const badLocal = zip([wbXml, ['xl/worksheets/sheet1.xml', '<x/>']]);
  badLocal.writeUInt32LE(0, 0);
  await rejects(parseXlsx(badLocal, 10), 'malformed');
  const cut = await workbook([HEADER]);
  await rejects(parseFile('u.xlsx', cut.subarray(0, cut.length - 30)), 'malformed');
  await rejects(parseFile('u.csv', await workbook([HEADER])), 'type');
});

test('FR-07: zip directory — names and unpacked size; a broken entry is malformed', () => {
  const buf = zip([
    ['a.xml', 'abc'],
    ['b/c.xml', 'de'],
  ]);
  assert.deepEqual(zipEntries(buf), { names: ['a.xml', 'b/c.xml'], unpacked: 5 });
  const broken = Buffer.from(buf);
  broken.writeUInt32LE(0, broken.length - 22 - 2 * 46 - 'a.xml'.length - 'b/c.xml'.length);
  assert.throws(() => zipEntries(broken), FileError);
});
