// T-15 / FR-07 (critical): upload and preview through the API — acceptance (100 rows, 3 invalid →
// 97 + 3 with row numbers, nothing written), BVA on size (5 MiB −1 / = / +1) and rows (4,999 /
// 5,000 / 5,001), encodings and line endings, refused files, formula-like cells kept as text,
// cross-bank addresses refused without naming the bank, paging, 401/403 per role, other bank 404.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import {
  IMPORT_MAX_BYTES,
  IMPORT_MAX_ROWS,
  type ImportFileError,
  importFileProblem,
  importPreviewSchema,
} from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { HEADER, workbook } from '../unit/import-fixtures.ts';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';
import * as m from './import-helpers.ts';

const dbs = h.openDbs();
let server: FastifyInstance;

before(async () => {
  await h.prepare(dbs);
  server = await a.buildServer(dbs);
});
beforeEach(() => h.reset(dbs));
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const BRANCH = 'الرئيسي';

test('FR-07: acceptance — 100 rows with 3 invalid → 97 valid, 3 errors with row and reason, nothing written', async () => {
  const bank = await a.bank(dbs, 200);
  const rows = Array.from({ length: 100 }, () => m.row(BRANCH));
  rows[9] = m.row(BRANCH, { email: 'not-an-email' });
  rows[49] = m.row(BRANCH, { role: 'platform_admin' });
  rows[98] = m.row(BRANCH, { full_name: 'x' });
  const before = await m.countIn(dbs, bank.id, 'users');
  const res = await m.upload(server, bank.adminToken, 'users.csv', m.csv(rows));
  assert.equal(res.statusCode, 201);
  const p = importPreviewSchema.parse(res.json());
  assert.deepEqual([p.total, p.valid, p.invalid, p.status], [100, 97, 3, 'pending']);
  assert.deepEqual(
    p.errors.items.map((e) => [e.row, e.reasons]),
    [
      [11, ['email']],
      [51, ['role_platform']],
      [100, ['full_name']],
    ],
  );
  assert.deepEqual(p.seats, { used: 0, limit: 200, needed: 97 });
  assert.equal(await m.countIn(dbs, bank.id, 'users'), before);
  const [audit] = await a.auditRows(dbs, 'import.upload');
  assert.deepEqual(audit?.meta, { rows: 100, valid: 97, invalid: 3 });
  assert.equal(audit?.target, `import:${p.id}`);
});

test('FR-07: size BVA — 5 MiB − 1 and 5 MiB accepted, 5 MiB + 1 refused with 413', async () => {
  const bank = await a.bank(dbs, 10);
  const base = m.csv([m.row(BRANCH)]);
  const sized = (n: number) => Buffer.concat([base, Buffer.alloc(n - base.length, '\n')]);
  for (const [n, want] of [
    [IMPORT_MAX_BYTES - 1, 201],
    [IMPORT_MAX_BYTES, 201],
    [IMPORT_MAX_BYTES + 1, 413],
  ] as const) {
    const res = await m.upload(server, bank.adminToken, 'big.csv', sized(n));
    assert.equal(res.statusCode, want, `${n}`);
    if (want === 201) assert.equal(res.json().valid, 1);
  }
  // A declared length far over the limit is refused before the body is read.
  const res = await server.inject({
    method: 'POST',
    url: m.URL,
    headers: {
      cookie: `__Host-sid=${bank.adminToken}`,
      'content-type': 'multipart/form-data; boundary=x',
      'content-length': String(IMPORT_MAX_BYTES * 2),
    },
    payload: 'x',
  });
  assert.equal(res.statusCode, 413);
  assert.equal(await m.countIn(dbs, bank.id, 'imports'), 2);
});

test('FR-07: rows BVA — 4,999 and 5,000 accepted, 5,001 refused whole (422)', async () => {
  const bank = await a.bank(dbs, 10);
  for (const [n, want] of [
    [IMPORT_MAX_ROWS - 1, 201],
    [IMPORT_MAX_ROWS, 201],
    [IMPORT_MAX_ROWS + 1, 422],
  ] as const) {
    const rows = Array.from({ length: n }, (_, i) => m.row(BRANCH, { email: `r${i}@x.test` }));
    const res = await m.upload(server, bank.adminToken, 'rows.csv', m.csv(rows));
    assert.equal(res.statusCode, want, `${n}`);
    if (want === 201) assert.equal(res.json().total, n);
    else assert.equal(res.json().type, importFileProblem('too-many-rows'));
  }
  assert.equal(await m.countIn(dbs, bank.id, 'imports'), 2);
});

test('FR-07: encodings and line endings — BOM/no BOM × LF/CRLF, quoted commas and line breaks', async () => {
  const bank = await a.bank(dbs, 10);
  const rows = [
    m.row(BRANCH, { full_name: 'الأحمد, سارة' }),
    m.row(BRANCH, { full_name: 'سطر\nثانٍ' }),
  ];
  for (const bom of [true, false]) {
    for (const eol of ['\n', '\r\n']) {
      const res = await m.upload(server, bank.adminToken, 'u.csv', m.csv(rows, { bom, eol }));
      assert.equal(res.statusCode, 201);
      const p = res.json();
      assert.deepEqual([p.valid, p.invalid], [2, 0], `bom ${bom} eol ${JSON.stringify(eol)}`);
    }
  }
});

test('FR-07: refused files — empty, header only, wrong header, type, encoding, malformed, macro', async () => {
  const bank = await a.bank(dbs, 10);
  const header = Buffer.from('full_name,email,role,branch,employee_no\n');
  const table: Array<[string, Buffer, ImportFileError]> = [
    ['e.csv', Buffer.alloc(0), 'empty'],
    ['h.csv', header, 'no-rows'],
    ['w.csv', Buffer.from('name,mail\nx,y\n'), 'header'],
    ['ar.csv', Buffer.from('الاسم,البريد,الدور,الفرع,الرقم\nx,y,z,w,v\n'), 'header'],
    ['u.txt', header, 'type'],
    ['u.xls', header, 'type'],
    ['enc.csv', Buffer.from([0x66, 0xff, 0x0a]), 'encoding'],
    ['q.csv', Buffer.concat([header, Buffer.from('"open,x\n')]), 'malformed'],
    ['m.xlsm', await workbook([HEADER]), 'macro'],
    ['r.csv', await workbook([HEADER]), 'type'],
    ['r.xlsx', m.csv([m.row(BRANCH)]), 'type'],
  ];
  for (const [name, data, code] of table) {
    const res = await m.upload(server, bank.adminToken, name, data);
    assert.equal(res.statusCode, 422, name);
    assert.equal(res.json().type, importFileProblem(code), name);
  }
  const noFile = await m.upload(server, bank.adminToken, 'u.csv', header, 'other');
  assert.equal(noFile.statusCode, 422);
  const json = await a.call(server, 'POST', m.URL, bank.adminToken, { file: 'x' });
  assert.equal(json.statusCode, 400);
  assert.equal(await m.countIn(dbs, bank.id, 'imports'), 0);
  assert.equal((await a.auditRows(dbs, 'import.upload')).length, 0);
});

test('FR-07: XLSX good file — first sheet, formula cell refused, numbers as text', async () => {
  const bank = await a.bank(dbs, 10);
  const buf = await workbook(
    [
      HEADER,
      ['سارة', 'x1@imp.test', 'trainee', BRANCH, 10234],
      [{ formula: '"Sa"&"ra"', result: 'Sara' }, 'x2@imp.test', 'trainee', BRANCH, ''],
    ],
    [HEADER, ['other sheet', 'x3@imp.test', 'trainee', BRANCH, '']],
  );
  const res = await m.upload(server, bank.adminToken, 'users.xlsx', buf);
  assert.equal(res.statusCode, 201);
  const p = res.json();
  assert.deepEqual([p.total, p.valid], [2, 1]);
  assert.deepEqual(p.errors.items[0].reasons, ['formula', 'full_name']);
});

test('FR-07: formula-like text (= + - @) kept as typed text, never evaluated', async () => {
  const bank = await a.bank(dbs, 10);
  const res = await m.upload(
    server,
    bank.adminToken,
    'f.csv',
    m.csv([
      m.row('@فرع', { full_name: '=HYPERLINK("http://x","y")', employee_no: '+966' }),
      m.row(BRANCH, { full_name: '-سارة' }),
    ]),
  );
  assert.equal(res.statusCode, 201);
  const p = res.json();
  assert.deepEqual([p.valid, p.invalid], [2, 0]);
  assert.deepEqual(p.newBranches, { count: 1, names: ['@فرع'] });
  const [stored] = await h.unrestricted(
    dbs,
    ['import_rows'],
    (tx) => tx`select full_name, employee_no from import_rows order by row_no limit 1`,
  );
  assert.deepEqual(stored, { full_name: '=HYPERLINK("http://x","y")', employee_no: '+966' });
});

test('FR-07: addresses — duplicate in file (both rows), registered in this or another bank (same reason)', async () => {
  const bank = await a.bank(dbs, 10);
  const other = await a.bank(dbs, 10, 1);
  const otherEmail = `t0-${other.id}@bank.test`;
  const own = `admin-${bank.id}@bank.test`;
  const rows = [
    m.row(BRANCH, { email: 'dup@imp.test' }),
    m.row(BRANCH, { email: 'DUP@imp.test' }),
    m.row(BRANCH, { email: otherEmail.toUpperCase() }),
    m.row(BRANCH, { email: own }),
    m.row(BRANCH),
  ];
  const p = (await m.upload(server, bank.adminToken, 'd.csv', m.csv(rows))).json();
  assert.deepEqual(
    p.errors.items.map((e: { row: number; reasons: string[] }) => [e.row, e.reasons]),
    [
      [2, ['email_duplicate']],
      [3, ['email_duplicate']],
      [4, ['email_taken']],
      [5, ['email_taken']],
    ],
  );
  // Another bank's address and this bank's look the same: row, name, address, reason only.
  for (const e of p.errors.items) {
    assert.deepEqual(Object.keys(e).sort(), ['email', 'fullName', 'reasons', 'row']);
  }
});

test('FR-07: preview paging — offset/limit over error rows; bad paging → 422', async () => {
  const bank = await a.bank(dbs, 10);
  const rows = Array.from({ length: 130 }, (_, i) =>
    m.row(BRANCH, { role: i % 2 ? 'boss' : 'trainee' }),
  );
  const p = (await m.upload(server, bank.adminToken, 'p.csv', m.csv(rows))).json();
  assert.deepEqual([p.invalid, p.errors.items.length, p.errors.limit], [65, 50, 50]);
  const page = await a.call(server, 'GET', `${m.URL}/${p.id}?offset=50&limit=100`, bank.adminToken);
  assert.equal(page.statusCode, 200);
  const items = importPreviewSchema.parse(page.json()).errors.items;
  assert.equal(items.length, 15);
  assert.equal(items[0]?.row, 2 + 2 * 50 + 1);
  for (const q of ['limit=0', 'limit=101', 'offset=-1', 'offset=5001', 'x=1']) {
    assert.equal(
      (await a.call(server, 'GET', `${m.URL}/${p.id}?${q}`, bank.adminToken)).statusCode,
      422,
      q,
    );
  }
});

test('FR-07: permissions — no session 401; trainee, manager, platform admin 403; other bank 404', async () => {
  const ids = await h.seed(dbs);
  const file = m.csv([m.row(BRANCH)]);
  assert.equal((await m.upload(server, undefined, 'u.csv', file)).statusCode, 401);
  for (const key of ['trainee', 'manager', 'platform'] as const) {
    const token = await a.seeded(dbs, ids, key);
    assert.equal((await m.upload(server, token, 'u.csv', file)).statusCode, 403, key);
    assert.equal((await a.call(server, 'GET', `${m.URL}/${h.BANK_A}`, token)).statusCode, 403, key);
    const commit = await a.call(server, 'POST', `${m.URL}/${h.BANK_A}/commit`, token);
    assert.equal(commit.statusCode, 403, key);
  }
  const adminA = await a.seeded(dbs, ids, 'admin');
  const adminB = await a.seeded(dbs, ids, 'adminB');
  const p = (await m.upload(server, adminA, 'u.csv', m.csv([m.row('الفرع')]))).json();
  for (const url of [`${m.URL}/${p.id}`, `${m.URL}/not-a-uuid`]) {
    assert.equal((await a.call(server, 'GET', url, adminB)).statusCode, 404);
  }
  assert.equal((await a.call(server, 'POST', `${m.URL}/${p.id}/commit`, adminB)).statusCode, 404);
  assert.equal((await a.call(server, 'GET', `${m.URL}/${p.id}`, adminA)).statusCode, 200);
  assert.equal(await m.countIn(dbs, h.BANK_B, 'users'), 2);
});
