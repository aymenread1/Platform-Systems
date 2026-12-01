// FIX-02 / FR-07 (critical, D-01): the five row fields (full_name, email, role, branch,
// employee_no) crossed 3-wise with robust boundary values (FR-06 constraints), against an oracle
// written from the SRS, not from the code.
//
// Why 3-wise and not the full product: QUALITY (ب) asks for worst-case tables over INTERACTING
// variables. Here four of the five fields are checked by independent rules (one schema each: a
// fault in one cannot depend on the value of two others), and the one known interaction (role ×
// branch: a trainee needs a branch) involves two variables, which every 3-wise row set covers in
// full. With more than four variables a strength-3 covering array replaces the 9·7⁴ = 21,609-row
// product: every combination of any three fields is still exercised (583 rows), and the
// interacting variables of FR-07 (size × rows × type) are crossed in full, 7³, in
// tests/integration/imports-worst-case.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ImportColumn, ImportReason } from '@beh/shared';
import type { Cell } from '../../apps/server/src/modules/imports/file-error.ts';
import {
  type BranchRef,
  checkRow,
  resolve,
} from '../../apps/server/src/modules/imports/validate.ts';
import { cover3, missingTriples } from './covering-array.ts';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const BRANCHES: BranchRef[] = [
  { id: ID(1), name: 'فرع العليا', code: 'OLY', archived: false },
  { id: ID(3), name: 'فرع قديم', code: 'OLD', archived: true },
  { id: ID(4), name: 'Twin A', code: 'TW', archived: false },
  { id: ID(5), name: 'Twin B', code: 'TW', archived: false },
];
const TAKEN = 'taken@bank.sa';

const emailOf = (len: number) => {
  const local = 'a'.repeat(64);
  return `${local}@${'d'.repeat(len - 64 - 4)}.sa`;
};

/** Each field: [cell, the reasons the SRS gives for it alone]. */
type V = readonly [string, readonly ImportReason[]];
const FULL_NAME: readonly V[] = [
  [' ', ['full_name']], // blank after trim
  ['x', ['full_name']], // 1 < 2
  ['سا', []], // min
  ['سارة أحمد', []], // nominal
  ['م'.repeat(100), []], // max
  ['م'.repeat(101), ['full_name']], // max + 1
  ['=1+2', []], // formula-like text is kept as text, not refused
];
const EMAIL: readonly V[] = [
  ['', ['email']],
  ['not-an-email', ['email']],
  ['a@b.sa', []], // 6 = min
  ['Sara@Bank.SA', []], // nominal, case folded
  [emailOf(254), []], // max
  [emailOf(255), ['email']], // max + 1
  [TAKEN.toUpperCase(), ['email_taken']], // registered on the platform
];
const ROLE: readonly V[] = [
  ['trainee', []],
  ['manager', []],
  ['bank_admin', []],
  [' TRAINEE ', []],
  ['platform_admin', ['role_platform']],
  ['', ['role']],
  ['boss', ['role']],
];
const BRANCH: readonly V[] = [
  ['', []], // none (a trainee then needs one: see oracle)
  ['فرع العليا', []], // existing, by name
  ['oly', []], // existing, by code, any case
  ['فرع قديم', ['branch_archived']],
  ['tw', ['branch']], // a code two branches share
  ['ن', ['branch']], // new, 1 < 2
  ['نو', []], // new, min 2
  ['ب'.repeat(120), []], // new, max
  ['ب'.repeat(121), ['branch']], // new, max + 1
];
const EMPLOYEE_NO: readonly V[] = [
  ['', []], // optional
  ['1', []], // min
  ['E-100', []],
  ['7'.repeat(30), []], // max
  ['7'.repeat(31), ['employee_no']], // max + 1
  ['  12  ', []], // trimmed
  ['@12', []], // formula-like, kept as text
];

/** SRS oracle: the union of the fields' own reasons, plus FR-06 "a trainee needs a branch". */
function expected(r: Record<ImportColumn, V>): ImportReason[] {
  const out = new Set<ImportReason>(Object.values(r).flatMap(([, reasons]) => reasons));
  const role = r.role[0].trim().toLowerCase();
  if (role === 'trainee' && r.branch[0] === '') out.add('branch_required');
  return [...out].sort();
}

const VALUES = {
  full_name: FULL_NAME,
  email: EMAIL,
  role: ROLE,
  branch: BRANCH,
  employee_no: EMPLOYEE_NO,
};

test('FR-07: row fields 3-wise (robust values, 583 rows) — every row gets exactly the reasons the SRS gives', () => {
  const rows = cover3(VALUES);
  const sizes = Object.values(VALUES).map((v) => v.length);
  const asIndexes = rows.map((r) =>
    (Object.keys(VALUES) as ImportColumn[]).map((k) => VALUES[k].indexOf(r[k])),
  );
  assert.equal(missingTriples(asIndexes, sizes), 0, 'every 3-way combination is exercised');
  let valid = 0;
  for (const [i, r] of rows.entries()) {
    const cells = Object.fromEntries(
      Object.entries(r).map(([k, [cell]]) => [k, cell as Cell]),
    ) as Record<ImportColumn, Cell>;
    const draft = checkRow({ row: i + 2, cells, extra: false });
    const [got] = resolve([draft], BRANCHES, new Set([TAKEN])).rows;
    const want = expected(r);
    assert.deepEqual([...(got?.reasons ?? [])].sort(), want, `row ${i}: ${JSON.stringify(cells)}`);
    if (want.length === 0) {
      valid++;
      assert.equal(got?.email, r.email[0].trim().toLowerCase(), 'stored address is case-folded');
      assert.equal(got?.role, r.role[0].trim().toLowerCase());
    }
  }
  assert.ok(valid > 0 && valid < rows.length, `${valid} valid of ${rows.length}`);
});

test('FR-07: the one interacting pair, role × branch, crossed in full (7 × 9) with the other fields valid', () => {
  for (const role of ROLE) {
    for (const branch of BRANCH) {
      const r = {
        full_name: FULL_NAME[3] as V,
        email: EMAIL[3] as V,
        role,
        branch,
        employee_no: EMPLOYEE_NO[2] as V,
      };
      const cells = Object.fromEntries(Object.entries(r).map(([k, [c]]) => [k, c])) as Record<
        ImportColumn,
        Cell
      >;
      const [got] = resolve([checkRow({ row: 2, cells, extra: false })], BRANCHES, new Set()).rows;
      assert.deepEqual([...(got?.reasons ?? [])].sort(), expected(r), `${role[0]} × ${branch[0]}`);
    }
  }
});
