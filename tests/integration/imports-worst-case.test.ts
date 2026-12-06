// FIX-02 / FR-07 (critical, D-01): robust worst case 7³ over the three interacting variables of an
// upload — file size × data rows × file type — through the real API (multipart, 5 MiB limit,
// parse, preview). The 5ⁿ table (min, min+, nominal, max−, max) is the subset of these 7 values
// without the two out-of-range ones, so this table covers both.
//   size: 0 (empty), natural (the content unpadded), 1 MiB, 2.5 MiB, 5 MiB − 1, 5 MiB, 5 MiB + 1
//   rows: 0 (header only), 1, 2, 2,500, 4,999, 5,000, 5,001
//   type: .csv, .xlsx, .xlsm, .xls, .txt, a workbook named .csv, CSV text named .xlsx
// Oracle (SRS order of the whole-file checks): empty → 422 import-empty; over 5 MiB → 413; a
// macro-enabled name → import-macro; any other type mismatch → import-type; no rows → no-rows;
// 5,001 rows → too-many-rows; else 201 with total = valid = rows and nothing written to users.
// The five row fields are crossed 3-wise in tests/unit/import-3wise.test.ts.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  IMPORT_MAX_BYTES,
  IMPORT_MAX_ROWS,
  type ImportFileError,
  importFileProblem,
} from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { unzip } from '../../apps/server/src/modules/imports/zip.ts';
import { type Entry, HEADER, workbook, zip } from '../unit/import-fixtures.ts';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';
import * as m from './import-helpers.ts';

const dbs = h.openDbs();
let server: FastifyInstance;

before(async () => {
  await h.prepare(dbs);
  await h.reset(dbs);
  server = await a.buildServer(dbs);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const MiB = 1024 * 1024;
const SIZES = [
  'empty',
  'natural',
  MiB,
  2.5 * MiB,
  IMPORT_MAX_BYTES - 1,
  IMPORT_MAX_BYTES,
  IMPORT_MAX_BYTES + 1,
] as const;
const ROWS = [0, 1, 2, 2500, IMPORT_MAX_ROWS - 1, IMPORT_MAX_ROWS, IMPORT_MAX_ROWS + 1] as const;
type Content = 'csv' | 'xlsx';
/** [name, content, the file error its name and content give, or null when it is accepted]. */
const TYPES: ReadonlyArray<readonly [string, Content, ImportFileError | null]> = [
  ['users.csv', 'csv', null],
  ['users.xlsx', 'xlsx', null],
  ['users.xlsm', 'xlsx', 'macro'],
  ['users.xls', 'csv', 'type'],
  ['users.txt', 'csv', 'type'],
  ['book.csv', 'xlsx', 'type'],
  ['text.xlsx', 'csv', 'type'],
];

const cells = (n: number) =>
  Array.from({ length: n }, (_, i) => [
    `متدرب ${i}`,
    `w${i}@wc.test`,
    'trainee',
    'الرئيسي',
    `E${i}`,
  ]);

const natural = new Map<string, Buffer>();
/** The unpadded file: CSV text, or the workbook exactly as ExcelJS writes it. Cached. */
async function base(content: Content, rows: number): Promise<Buffer> {
  const key = `${content}:${rows}`;
  let buf = natural.get(key);
  if (!buf) {
    buf =
      content === 'csv'
        ? Buffer.from(`${[HEADER.join(','), ...cells(rows).map((r) => r.join(','))].join('\n')}\n`)
        : await workbook([HEADER, ...cells(rows)]);
    natural.set(key, buf);
  }
  return buf;
}

const PAD = 'docProps/pad.bin';
/**
 * The file at exactly `size` bytes: CSV gets blank lines (never counted as rows); a workbook is
 * re-zipped with a stored padding part (not a sheet, not a macro part) of the missing length.
 */
function padded(file: Buffer, content: Content, size: number): Buffer {
  if (content === 'csv') return Buffer.concat([file, Buffer.alloc(size - file.length, '\n')]);
  const parts = unzip(file).map(({ name, data }): Entry => [name, data, { deflate: true }]);
  const bare = zip(parts);
  const pad = size - bare.length - 76 - 2 * PAD.length;
  return zip([...parts, [PAD, Buffer.alloc(pad, 0x20)]]);
}

async function fileFor(content: Content, rows: number, size: (typeof SIZES)[number]) {
  if (size === 'empty') return Buffer.alloc(0);
  const file = await base(content, rows);
  if (size === 'natural') return file;
  const out = padded(file, content, size);
  assert.equal(out.length, size, `${content} ${rows} rows padded to ${size}`);
  return out;
}

type Want =
  | { status: 201; rows: number }
  | { status: 413 }
  | { status: 422; code: ImportFileError };

/** The SRS order of the whole-file checks. */
function oracle(
  size: (typeof SIZES)[number],
  rows: number,
  typeError: ImportFileError | null,
): Want {
  if (size === 'empty') return { status: 422, code: 'empty' };
  if (typeof size === 'number' && size > IMPORT_MAX_BYTES) return { status: 413 };
  if (typeError) return { status: 422, code: typeError };
  if (rows === 0) return { status: 422, code: 'no-rows' };
  if (rows > IMPORT_MAX_ROWS) return { status: 422, code: 'too-many-rows' };
  return { status: 201, rows };
}

test('FR-07: robust worst case 7³ — file size × data rows × file type (343 uploads), each answered as the SRS orders the checks', async () => {
  const seen = new Map<string, number>();
  for (const [name, content, typeError] of TYPES) {
    await h.reset(dbs);
    const bank = await a.bank(dbs, 10);
    let previews = 0;
    for (const rows of ROWS) {
      for (const size of SIZES) {
        const label = `${name} rows=${rows} size=${size}`;
        const want = oracle(size, rows, typeError);
        const res = await m.upload(
          server,
          bank.adminToken,
          name,
          await fileFor(content, rows, size),
        );
        assert.equal(res.statusCode, want.status, label);
        if (want.status === 201) {
          previews++;
          const p = res.json();
          assert.deepEqual([p.total, p.valid, p.invalid], [rows, rows, 0], label);
        } else if (want.status === 422) {
          assert.equal(res.json().type, importFileProblem(want.code), label);
        }
        const k = want.status === 422 ? want.code : String(want.status);
        seen.set(k, (seen.get(k) ?? 0) + 1);
      }
    }
    assert.equal(
      await m.countIn(dbs, bank.id, 'imports'),
      previews,
      `${name}: only accepted files stored`,
    );
    assert.equal(await a.activeTrainees(dbs, bank.id), 0, `${name}: nothing written before commit`);
  }
  // Every outcome class of the oracle was reached (the table is not degenerate).
  assert.deepEqual([...seen.keys()].sort(), [
    '201',
    '413',
    'empty',
    'macro',
    'no-rows',
    'too-many-rows',
    'type',
  ]);
  assert.equal(
    [...seen.values()].reduce((x, y) => x + y, 0),
    343,
  );
});
