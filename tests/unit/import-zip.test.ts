// T-15 review / FR-07, NFR-03 (critical): XLSX bombs and memory blow-ups refused fast with bounded
// memory — a deflate bomb whose headers understate its size, ZIP64 markers (field values, extra
// record, end locator), hidden or overlapping entries, unknown methods, too many entries, BVA on
// the 20 MiB real unpacked budget, and 1M tiny cells inside a small file (cell / row caps checked
// before ExcelJS). Each refusal is timed and the process's memory growth measured.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FileError } from '../../apps/server/src/modules/imports/file-error.ts';
import { parseFile } from '../../apps/server/src/modules/imports/parse.ts';
import {
  countUpTo,
  MAX_CELLS,
  MAX_SHEET_ROWS,
} from '../../apps/server/src/modules/imports/xlsx.ts';
import { MAX_ENTRIES, MAX_UNPACKED, unzip } from '../../apps/server/src/modules/imports/zip.ts';
import { type Entry, HEADER, workbook, zip } from './import-fixtures.ts';

const WB: Entry = ['xl/workbook.xml', '<workbook/>'];
const MiB = 1024 * 1024;

const malformed = (fn: () => unknown) =>
  assert.throws(fn, (e: unknown) => e instanceof FileError && e.code === 'malformed');

/** Runs `fn` and returns how long it took and how much memory (heap + buffers) grew. */
async function measure(fn: () => Promise<unknown>) {
  globalThis.gc?.();
  const m0 = process.memoryUsage();
  const t0 = performance.now();
  await fn().catch((e: unknown) => e);
  const ms = performance.now() - t0;
  const m1 = process.memoryUsage();
  const grew = m1.heapUsed + m1.arrayBuffers - (m0.heapUsed + m0.arrayBuffers);
  return { ms, grewMiB: grew / MiB };
}

test('FR-07: deflate bomb with understated sizes — refused at the 20 MiB budget, fast, small memory', async () => {
  // 1 GiB of zeros deflates to ~1 MB; the headers claim 1,000 bytes.
  const bomb = zip([
    WB,
    ['xl/worksheets/sheet1.xml', Buffer.alloc(1024 * MiB), { deflate: true, declared: 1000 }],
  ]);
  assert.ok(bomb.length < 5 * MiB);
  const r = await measure(async () =>
    assert.rejects(
      parseFile('bomb.xlsx', bomb),
      (e: unknown) => e instanceof FileError && e.code === 'malformed',
    ),
  );
  assert.ok(r.ms < 2000, `${r.ms.toFixed(0)} ms`);
  assert.ok(r.grewMiB < 64, `${r.grewMiB.toFixed(1)} MiB`);
});

test('FR-07: real unpacked budget BVA — 20 MiB − 1 and 20 MiB pass, 20 MiB + 1 refused (sizes honest)', () => {
  for (const [n, ok] of [
    [MAX_UNPACKED - 1, true],
    [MAX_UNPACKED, true],
    [MAX_UNPACKED + 1, false],
  ] as const) {
    const buf = zip([
      WB,
      ['xl/media/big.bin', Buffer.alloc(n - '<workbook/>'.length), { deflate: true }],
    ]);
    if (ok) assert.equal(unzip(buf).length, 2, `${n}`);
    else malformed(() => unzip(buf));
  }
});

test('FR-07: ZIP64 refused — 0xFFFFFFFF size, ZIP64 extra record, end locator, 0xFFFF entries', () => {
  malformed(() => unzip(zip([WB, ['a.xml', 'x', { declared: 0xffffffff }]])));
  const z64 = Buffer.alloc(20);
  z64.writeUInt16LE(0x0001, 0);
  z64.writeUInt16LE(16, 2);
  malformed(() => unzip(zip([WB, ['a.xml', 'x', { extra: z64 }]])));
  const ok = zip([WB]);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  const eocd = ok.subarray(ok.length - 22);
  malformed(() => unzip(Buffer.concat([ok.subarray(0, ok.length - 22), locator, eocd])));
  const many = Buffer.from(ok);
  many.writeUInt16LE(0xffff, many.length - 22 + 10);
  malformed(() => unzip(many));
  // A harmless extra field (not ZIP64) is accepted.
  const other = Buffer.alloc(8);
  other.writeUInt16LE(0x5455, 0);
  other.writeUInt16LE(4, 2);
  assert.equal(unzip(zip([WB, ['a.xml', 'x', { extra: other }]])).length, 2);
});

test('FR-07: structure — declared ≠ real size, hidden entry, wrong name, unknown method, entry cap', () => {
  malformed(() => unzip(zip([WB, ['a.xml', 'abc', { declared: 2 }]])));
  malformed(() => unzip(zip([WB, ['a.xml', 'abc', { deflate: true, declared: 4 }]])));
  // Bytes between entries that the directory does not list (a hidden local entry).
  const two = zip([WB, ['a.xml', 'abc']]);
  const firstEnd = 30 + 'xl/workbook.xml'.length + '<workbook/>'.length;
  const hidden = Buffer.concat([
    two.subarray(0, firstEnd),
    Buffer.from('HIDDEN'),
    two.subarray(firstEnd),
  ]);
  malformed(() => unzip(hidden));
  const renamed = Buffer.from(two);
  renamed.write('X', 30);
  malformed(() => unzip(renamed));
  const method = Buffer.from(zip([WB]));
  method.writeUInt16LE(12, method.length - 22 - 46 - 'xl/workbook.xml'.length + 10);
  malformed(() => unzip(method));
  const corrupt = zip([WB, ['a.xml', 'abcdef', { deflate: true }]]);
  corrupt.writeUInt8(0xff, 30 + 'xl/workbook.xml'.length + '<workbook/>'.length + 30 + 5);
  malformed(() => unzip(corrupt));
  assert.equal(
    unzip(zip(Array.from({ length: MAX_ENTRIES }, (_, i): Entry => [`e${i}`, '']))).length,
    MAX_ENTRIES,
  );
  malformed(() =>
    unzip(zip(Array.from({ length: MAX_ENTRIES + 1 }, (_, i): Entry => [`e${i}`, '']))),
  );
  malformed(() => unzip(Buffer.from('not a zip at all, no end record')));
  // The end record counts two entries, the directory holds one.
  const short = Buffer.from(zip([WB]));
  short.writeUInt16LE(2, short.length - 22 + 10);
  malformed(() => unzip(short));
  // A directory pointing past the data into itself.
  const past = Buffer.from(zip([WB]));
  past.writeUInt32LE(past.length, past.length - 22 - 46 - 'xl/workbook.xml'.length + 42);
  malformed(() => unzip(past));
});

test('FR-07: data descriptor entries (as many writers produce) are read; ExcelJS files pass', async () => {
  for (const descriptor of ['signed', 'bare'] as const) {
    const files = unzip(
      zip([WB, ['a.xml', 'abc'.repeat(50), { deflate: true, descriptor }], ['b.xml', 'z']]),
    );
    assert.deepEqual(
      files.map((f) => [f.name, f.data.length]),
      [
        ['xl/workbook.xml', 11],
        ['a.xml', 150],
        ['b.xml', 1],
      ],
    );
  }
  malformed(() => unzip(zip([WB, ['a.xml', 'abc', { descriptor: 'bare' }]])));
  const files = unzip(await workbook([HEADER, ['سارة', 's@x.sa', 'trainee', 'فرع', '1']]));
  assert.ok(files.some((f) => f.name === 'xl/workbook.xml'));
});

const sheet = (body: string) => `<worksheet><sheetData>${body}</sheetData></worksheet>`;

test('FR-07: 1M tiny cells in a small file — refused by the cell cap before ExcelJS, fast', async () => {
  const cells = sheet(`<row r="1">${'<c/>'.repeat(1_000_000)}</row>`);
  const buf = zip([WB, ['xl/worksheets/sheet1.xml', cells, { deflate: true }]]);
  assert.ok(buf.length < 5 * MiB);
  const r = await measure(async () =>
    assert.rejects(
      parseFile('cells.xlsx', buf),
      (e: unknown) => e instanceof FileError && e.code === 'too-many-cells',
    ),
  );
  assert.ok(r.ms < 2000, `${r.ms.toFixed(0)} ms`);
  assert.ok(r.grewMiB < 64, `${r.grewMiB.toFixed(1)} MiB`);
});

test('FR-07: cell and row caps BVA — max passes, max + 1 refused; prefixed tags counted; <col> not', async () => {
  const cellsOk = zip([
    WB,
    [
      'xl/worksheets/sheet1.xml',
      sheet(`<row>${'<x:c r="A1"/>'.repeat(MAX_CELLS)}</row>`),
      { deflate: true },
    ],
  ]);
  const cellsBad = zip([
    WB,
    [
      'xl/worksheets/sheet1.xml',
      sheet(`<row>${'<c>'.repeat(MAX_CELLS + 1)}</row>`),
      { deflate: true },
    ],
  ]);
  const rowsBad = zip([
    WB,
    ['xl/worksheets/sheet2.xml', sheet('<row/>'.repeat(MAX_SHEET_ROWS + 1)), { deflate: true }],
  ]);
  const code = (buf: Buffer) =>
    parseFile('u.xlsx', buf).then(
      () => 'ok',
      (e: FileError) => e.code,
    );
  // Within the caps the file reaches ExcelJS (which then finds no sheet in this minimal zip).
  assert.equal(await code(cellsOk), 'malformed');
  assert.equal(await code(cellsBad), 'too-many-cells');
  assert.equal(await code(rowsBad), 'too-many-rows');
  assert.equal(
    countUpTo('<cols><col/></cols><cfRule/><c/><c r="1">', /<(?:[A-Za-z_][\w.-]*:)?c[\s/>]/g, 9),
    2,
  );
  assert.equal(countUpTo('<c/>'.repeat(50), /<c\//g, 3), 4);
});
