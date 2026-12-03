// FIX-04 / gate D-19 (QUALITY ب) FR-06 (critical): the five input fields of a new user crossed
// 3-wise (tests/unit/covering-array.ts): full name (1/2/100/101 chars), email (6/254 chars valid,
// 5/255 chars, no «@»), role (trainee, manager, bank_admin, platform_admin, unknown), branch
// (this bank's, none, unknown id, another bank's, malformed) and employee number (none, 0/1/30/31
// chars). Every combination of values of any three fields is in some row; each row is sent through
// the API and must give exactly the oracle's answer: 201 when every field is valid and the
// trainee-needs-a-branch rule holds, else 422 with nothing written.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import { cover3, missingTriples } from '../unit/covering-array.ts';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
const URL = '/api/v1/admin/users';
let server: FastifyInstance;
let admin: string;
let branch: string;
let foreignBranch: string;

before(async () => {
  await h.prepare(dbs);
  server = await a.buildServer(dbs);
});
beforeEach(async () => {
  await h.reset(dbs);
  const ids = await h.seed(dbs);
  admin = await a.seeded(dbs, ids, 'admin');
  const one = (bank: string) =>
    withTenant(dbs.owner, bank, (tx) => tx`select id from branches limit 1`);
  branch = String((await one(h.BANK_A))[0]?.id);
  foreignBranch = String((await one(h.BANK_B))[0]?.id);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const VALUES = {
  fullName: [1, 2, 100, 101],
  email: ['len6', 'len254', 'len5', 'len255', 'noAt'],
  role: ['trainee', 'manager', 'bank_admin', 'platform_admin', 'root'],
  branch: ['own', 'none', 'unknown', 'foreign', 'malformed'],
  employeeNo: [null, 0, 1, 30, 31],
} as const;
type Row = ReturnType<typeof cover3<typeof VALUES>>[number];

/** A unique address (two letters from `n`) of exactly 5, 6, 254 or 255 characters, or none with no «@». */
function emailOf(kind: Row['email'], n: number): string {
  if (kind === 'noAt') return `user${n}.bank.test`;
  const len = Number(kind.slice(3));
  const abc = 'abcdefghijklmnopqrstuvwxyz';
  const [x, y] = [abc[n % 26] as string, abc[Math.floor(n / 26) % 26] as string];
  if (len === 5) return `${x}@${y}.s`;
  if (len === 6) return `${x}@${y}.sa`;
  return `${x}${y}@${'d'.repeat(len - 6)}.sa`;
}

function bodyOf(row: Row, n: number): Record<string, unknown> {
  const branchId = {
    own: branch,
    none: null,
    unknown: randomUUID(),
    foreign: foreignBranch,
    malformed: 'not-a-uuid',
  }[row.branch];
  return {
    fullName: 'س'.repeat(row.fullName),
    email: emailOf(row.email, n),
    role: row.role,
    branchId,
    employeeNo: row.employeeNo === null ? null : 'E'.repeat(row.employeeNo),
  };
}

/** The oracle: 201 only when every field is valid and a trainee has a branch. */
function expected(row: Row): number {
  const valid =
    row.fullName >= 2 &&
    row.fullName <= 100 &&
    (row.email === 'len6' || row.email === 'len254') &&
    ['trainee', 'manager', 'bank_admin'].includes(row.role) &&
    (row.branch === 'own' || row.branch === 'none') &&
    (row.employeeNo === null || (row.employeeNo >= 1 && row.employeeNo <= 30)) &&
    !(row.role === 'trainee' && row.branch === 'none');
  return valid ? 201 : 422;
}

const rows = cover3(VALUES);

test('FR-06: the 3-wise table holds every value triple of the five fields (asserted)', () => {
  const keys = Object.keys(VALUES) as Array<keyof typeof VALUES>;
  const index = rows.map((r) => keys.map((k) => (VALUES[k] as readonly unknown[]).indexOf(r[k])));
  assert.equal(
    missingTriples(
      index,
      keys.map((k) => VALUES[k].length),
    ),
    0,
  );
  assert.ok(rows.length < 5 * 5 * 5 * 5 * 4, `${rows.length} rows, far fewer than the product`);
  for (const [k, len] of [
    ['len6', 6],
    ['len254', 254],
    ['len5', 5],
    ['len255', 255],
  ] as const) {
    for (let n = 0; n < 40; n++) assert.equal(emailOf(k, n).length, len, `${k} ${n}`);
  }
});

test('FR-06: 3-wise — every row of name × email × role × branch × employee number gives the oracle answer', async () => {
  const before = await h.countRows(dbs, 'users');
  let created = 0;
  for (const [n, row] of rows.entries()) {
    const res = await a.call(server, 'POST', URL, admin, bodyOf(row, n));
    assert.equal(res.statusCode, expected(row), `row ${n}: ${JSON.stringify(row)} → ${res.body}`);
    if (res.statusCode === 201) {
      created++;
      assert.equal(res.json().role, row.role);
    }
  }
  assert.equal(created, rows.filter((r) => expected(r) === 201).length);
  assert.ok(created >= 1, `${created} of ${rows.length} rows valid`);
  assert.equal(await h.countRows(dbs, 'users'), before + created, 'a 422 wrote nothing');
  const [p] = await h.unrestricted(
    dbs,
    ['users'],
    (tx) => tx`select count(*)::int as n from users where role = 'platform_admin'`,
  );
  assert.equal(p?.n, 1, 'no platform admin made');
});
