// Gate cycle 2 M3 (FR-07, critical): cells holding SQL metacharacters — quotes, `'; drop table`,
// `--`, LIKE wildcards, backslash, `$1`, Arabic and emoji — pushed through preview AND commit, in
// CSV and XLSX. Each is stored verbatim (parameterised SQL, nothing interpreted). A null byte
// (PostgreSQL text cannot hold it) refuses a CSV whole (encoding); the row rule that refuses it in
// any cell (an XLSX writer cannot carry one) is in tests/unit/import-validate.test.ts. Never a 500. The
// other bank's users and branches are untouched.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { importFileProblem } from '@beh/shared';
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

const META = [
  "'; drop table users; --",
  "x' OR '1'='1",
  '--',
  '%',
  '_',
  '\\',
  '$1',
  'O\'Brien "q"',
  'a\\%_b',
  'العميل؛ ‏مرحبا',
  '😀 emoji',
  '1) UNION SELECT 1 --',
];
/** Longer than employee_no's 30 characters: refused by the schema, never reaching SQL. */
const LONG = '1) UNION SELECT email FROM users --';

/** One valid row per payload: the payload in the name, a new branch's name and the employee no. */
const rows = () =>
  META.map((v, i) => ({
    full_name: `ف ${v}`,
    email: `meta${i}@imp.test`,
    role: 'trainee',
    branch: `فرع ${v}`,
    employee_no: v,
  }));

async function snapshot(bank: string) {
  const users = await m.usersOf(dbs, bank);
  const branches = await m.countIn(dbs, bank, 'branches');
  return { users, branches };
}

test('FR-07: injection — SQL metacharacter cells stored verbatim through CSV preview and commit', async () => {
  const bank = await a.bank(dbs, 100);
  const other = await a.bank(dbs, 100, 3);
  const otherBefore = await snapshot(other.id);
  const long = m.row('الرئيسي', { full_name: `ف ${LONG}`, employee_no: LONG });
  const up = await m.upload(server, bank.adminToken, 'meta.csv', m.csv([...rows(), long]));
  assert.equal(up.statusCode, 201);
  const p = up.json();
  assert.deepEqual([p.total, p.valid, p.invalid], [META.length + 1, META.length, 1]);
  assert.deepEqual(p.errors.items[0].reasons, ['employee_no']);
  assert.equal(p.newBranches.count, META.length);
  const res = await a.call(server, 'POST', `${m.URL}/${p.id}/commit`, bank.adminToken);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().result, { created: META.length, branches: META.length });
  const stored = (await m.usersOf(dbs, bank.id)).filter((u) => u.email.endsWith('@imp.test'));
  const want = rows().map((r) => ({
    email: r.email,
    full_name: r.full_name,
    role: 'trainee',
    branch: r.branch,
    employee_no: r.employee_no,
  }));
  const byEmail = (x: { email: string }, y: { email: string }) => x.email.localeCompare(y.email);
  assert.deepEqual(stored.sort(byEmail), want.sort(byEmail));
  assert.deepEqual(await snapshot(other.id), otherBefore, 'the other bank is untouched');
});

test('FR-07: injection — the same cells in XLSX preview as valid rows, nothing written before commit', async () => {
  const bank = await a.bank(dbs, 100);
  const before = await m.countIn(dbs, bank.id, 'users');
  const cells = rows().map((r) => [r.full_name, r.email, r.role, r.branch, r.employee_no]);
  const res = await m.upload(
    server,
    bank.adminToken,
    'meta.xlsx',
    await workbook([HEADER, ...cells]),
  );
  assert.equal(res.statusCode, 201);
  assert.deepEqual([res.json().valid, res.json().invalid], [META.length, 0]);
  assert.equal(await m.countIn(dbs, bank.id, 'users'), before);
});

const NUL_ROWS = [
  m.row('الرئيسي', { full_name: 'سا\u0000رة' }),
  m.row('الرئيسي', { employee_no: '12\u000034' }),
  m.row('فرع\u0000جديد'),
  m.row('الرئيسي', { email: 'ok@imp.test' }),
];

test('FR-07: injection — a null byte in a CSV refuses the whole file (422 encoding), nothing written', async () => {
  const bank = await a.bank(dbs, 100);
  const other = await a.bank(dbs, 100, 2);
  const otherBefore = await snapshot(other.id);
  const up = await m.upload(server, bank.adminToken, 'nul.csv', m.csv(NUL_ROWS));
  assert.equal(up.statusCode, 422);
  assert.equal(up.json().type, importFileProblem('encoding'));
  assert.equal(await m.countIn(dbs, bank.id, 'imports'), 0);
  assert.deepEqual(await snapshot(other.id), otherBefore, 'the other bank is untouched');
});
