// T-15 / FR-07 (critical): the row rules without a database — a decision table of per-row reasons,
// robust BVA on every field length, branch resolution (name, code, archived, ambiguous, new),
// duplicates and registered addresses, fast-check (valid + invalid = rows, and a valid row is
// always a valid FR-06 user), linear time (no nested loops), and the CSV template / cell escaping.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  csvCell,
  IMPORT_COLUMNS,
  type ImportColumn,
  importTemplate,
  userInputSchema,
} from '@beh/shared';
import fc from 'fast-check';
import { parseCsv } from '../../apps/server/src/modules/imports/csv.ts';
import { type Cell, FORMULA_CELL } from '../../apps/server/src/modules/imports/file-error.ts';
import type { ImportRecord } from '../../apps/server/src/modules/imports/parse.ts';
import {
  type BranchRef,
  checkRow,
  type RowDraft,
  resolve,
} from '../../apps/server/src/modules/imports/validate.ts';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const BRANCHES: BranchRef[] = [
  { id: ID(1), name: 'فرع العليا', code: 'OLY', archived: false },
  { id: ID(2), name: 'Main', code: 'M1', archived: false },
  { id: ID(3), name: 'فرع قديم', code: 'OLD', archived: true },
  { id: ID(4), name: 'Twin A', code: 'TW', archived: false },
  { id: ID(5), name: 'Twin B', code: 'TW', archived: false },
];

const GOOD: Record<ImportColumn, Cell> = {
  full_name: 'سارة أحمد',
  email: 'Sara@Bank.SA',
  role: 'trainee',
  branch: 'فرع العليا',
  employee_no: '10234',
};
const rec = (
  over: Partial<Record<ImportColumn, Cell>> = {},
  row = 2,
  extra = false,
): ImportRecord => ({
  row,
  cells: { ...GOOD, ...over },
  extra,
});
const reasonsOf = (over: Partial<Record<ImportColumn, Cell>>, extra = false) =>
  resolve([checkRow(rec(over, 2, extra))], BRANCHES, new Set(['taken@bank.sa'])).rows[0]?.reasons;

test('FR-07: per-row decision table — each condition gives its reason, a clean row none', () => {
  const table: Array<[Partial<Record<ImportColumn, Cell>>, string[], boolean?]> = [
    [{}, []],
    [{ full_name: ' ' }, ['full_name']],
    [{ email: 'not-an-email' }, ['email']],
    [{ email: 'TAKEN@bank.sa' }, ['email_taken']],
    [{ role: 'boss' }, ['role']],
    [{ role: '' }, ['role']],
    [{ role: 'platform_admin' }, ['role_platform']],
    [{ role: ' Platform_Admin ' }, ['role_platform']],
    [{ role: 'BANK_ADMIN', branch: '' }, []],
    [{ role: 'manager', branch: '' }, []],
    [{ branch: '' }, ['branch_required']],
    [{ branch: 'فرع قديم' }, ['branch_archived']],
    [{ branch: 'tw' }, ['branch']],
    [{ branch: 'x' }, ['branch']],
    [{ branch: 'oly' }, []],
    [{ branch: ' MAIN ' }, []],
    [{ branch: 'فرع جديد' }, []],
    [{ employee_no: 'x'.repeat(31) }, ['employee_no']],
    [{ employee_no: '' }, []],
    [{ full_name: FORMULA_CELL }, ['formula', 'full_name']],
    [{}, ['columns'], true],
    [{ full_name: '=HYPERLINK("x")', employee_no: '+966', branch: '@فرع' }, []],
    [
      { full_name: 'x', email: 'bad', role: 'platform_admin' },
      ['full_name', 'email', 'role_platform'],
    ],
  ];
  for (const [over, want, extra] of table) {
    assert.deepEqual(reasonsOf(over, extra)?.sort(), [...want].sort(), JSON.stringify(over));
  }
});

test('FR-07: robust BVA — full_name 2–100, email 6–254, employee_no 1–30, new branch 2–120', () => {
  const at = (min: number, max: number) => [min - 1, min, min + 1, max - 1, max, max + 1];
  for (const n of at(2, 100)) {
    assert.equal(reasonsOf({ full_name: 'س'.repeat(n) })?.length, n >= 2 && n <= 100 ? 0 : 1);
  }
  for (const n of at(1, 30).filter((n) => n > 0)) {
    assert.equal(reasonsOf({ employee_no: '7'.repeat(n) })?.length, n <= 30 ? 0 : 1);
  }
  for (const n of at(2, 120).filter((n) => n > 0)) {
    assert.equal(reasonsOf({ branch: 'ف'.repeat(n) })?.length, n >= 2 && n <= 120 ? 0 : 1, `${n}`);
  }
  // Total length n: n − 5 letters then '@b.sa'; n = 5 leaves an empty local part.
  for (const n of [5, 6, 7, 253, 254, 255]) {
    const email = `${'a'.repeat(n - 5)}@b.sa`;
    assert.equal(email.length, n);
    assert.equal(reasonsOf({ email })?.length, n >= 6 && n <= 254 ? 0 : 1, `${n}`);
  }
});

test('FR-07: duplicates in the file — every row using the address is refused (case-insensitive)', () => {
  const drafts = [
    rec({ email: 'a@b.sa' }, 2),
    rec({ email: 'c@b.sa' }, 3),
    rec({ email: 'A@B.SA' }, 4),
    rec({ email: 'bad', full_name: 'Bad' }, 5),
    rec({ email: 'bad', full_name: 'Bad2' }, 6),
  ].map(checkRow);
  const out = resolve(drafts, BRANCHES, new Set());
  assert.deepEqual(
    out.rows.map((r) => r.reasons),
    [['email_duplicate'], [], ['email_duplicate'], ['email'], ['email']],
  );
});

test('FR-07: new branches — listed once per name (case-insensitive), only from valid rows', () => {
  const drafts = [
    rec({ email: 'a@b.sa', branch: 'New One' }),
    rec({ email: 'b@b.sa', branch: 'new one' }),
    rec({ email: 'c@b.sa', branch: 'Other', role: 'boss' }),
    rec({ email: 'd@b.sa', branch: 'Mgr Branch', role: 'manager' }),
  ].map(checkRow);
  const out = resolve(drafts, BRANCHES, new Set());
  assert.deepEqual([...out.newBranches.values()], ['New One', 'Mgr Branch']);
  assert.equal(out.seatsNeeded, 2);
});

test('FR-07: a valid row is a valid FR-06 user (same schema) — normalised email', () => {
  const [row] = resolve([checkRow(rec())], BRANCHES, new Set()).rows;
  assert.equal(row?.email, 'sara@bank.sa');
  const user = {
    fullName: row?.fullName,
    email: row?.email,
    role: row?.role,
    branchId: ID(1),
    employeeNo: row?.employeeNo,
  };
  assert.equal(userInputSchema.safeParse(user).success, true);
});

const cellArb: fc.Arbitrary<Cell> = fc.oneof(
  fc.constantFrom('', ' ', 'trainee', 'manager', 'platform_admin', 'Main', 'OLY', 'فرع قديم'),
  fc.constantFrom('a@b.sa', 'x@y.sa', 'bad@', '=1+1', '@x', 'سارة أحمد', 'x'.repeat(40)),
  fc.string({ maxLength: 8 }),
  fc.constant(FORMULA_CELL),
);
const recordArb = fc.record(
  Object.fromEntries(IMPORT_COLUMNS.map((c) => [c, cellArb])) as Record<
    ImportColumn,
    typeof cellArb
  >,
);

test('FR-07: property — for any rows, valid + invalid = rows; valid rows are FR-06 users', () => {
  fc.assert(
    fc.property(fc.array(fc.tuple(recordArb, fc.boolean()), { maxLength: 40 }), (list) => {
      const drafts = list.map(([cells, extra], i) => checkRow({ row: i + 2, cells, extra }));
      const out = resolve(drafts, BRANCHES, new Set(['x@y.sa']));
      const valid = out.rows.filter((r) => r.reasons.length === 0);
      const invalid = out.rows.filter((r) => r.reasons.length > 0);
      assert.equal(valid.length + invalid.length, list.length);
      const emails = valid.map((r) => r.email);
      assert.equal(new Set(emails).size, emails.length);
      for (const r of valid) {
        const u = { ...r, branchId: r.branch === null ? null : ID(9) };
        const input = {
          fullName: u.fullName,
          email: u.email,
          role: u.role,
          branchId: u.branchId,
          employeeNo: u.employeeNo,
        };
        assert.equal(userInputSchema.safeParse(input).success, true, JSON.stringify(input));
      }
    }),
    { numRuns: 300 },
  );
});

/** Median-free timing of `fn` on n rows: best of 3 runs (ms). */
function time(fn: () => void): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3; i++) {
    const t = performance.now();
    fn();
    best = Math.min(best, performance.now() - t);
  }
  return best;
}

test('FR-07: hot path 5 — duplicate and branch checks are linear (×4 rows → well under ×16 time)', () => {
  const drafts = (n: number): RowDraft[] =>
    Array.from({ length: n }, (_, i) =>
      checkRow(rec({ email: `u${i % (n - 1)}@b.sa`, branch: `Branch ${i % 500}` }, i + 2)),
    );
  const small = drafts(5000);
  const big = drafts(20000);
  const ts = time(() => resolve(small, BRANCHES, new Set()));
  const tb = time(() => resolve(big, BRANCHES, new Set()));
  assert.ok(tb / Math.max(ts, 0.5) < 10, `5k: ${ts.toFixed(1)}ms, 20k: ${tb.toFixed(1)}ms`);
  assert.ok(tb < 1000, `20k rows took ${tb.toFixed(0)}ms`);
});

test('FR-07: CSV template and cells — formula-like text neutralised, quoting per RFC 4180', () => {
  assert.equal(csvCell('سارة'), 'سارة');
  for (const s of ['=1+1', '+966', '-5', '@SUM(A1)', '\tx', '\rx'])
    assert.equal(csvCell(s)[0] === "'" || csvCell(s)[1] === "'", true, s);
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  const tpl = importTemplate();
  assert.ok(tpl.startsWith('﻿'));
  const recs = parseCsv(tpl.slice(1), 10);
  assert.deepEqual(recs[0]?.cells, [...IMPORT_COLUMNS]);
  const row = resolve(
    [
      checkRow({
        row: 2,
        cells: Object.fromEntries(
          IMPORT_COLUMNS.map((c, i) => [c, recs[1]?.cells[i] ?? '']),
        ) as Record<ImportColumn, Cell>,
        extra: false,
      }),
    ],
    [],
    new Set(),
  ).rows[0];
  assert.deepEqual(row?.reasons, []);
});

// Gate cycle 2 M3: PostgreSQL text cannot hold U+0000, so a cell with a null byte must be refused
// with its field's reason by the row rule (whatever parser produced it), never reach SQL as a 500.
test('FR-07: injection — a null byte in any text cell refuses the row with that field reason', () => {
  const table: Array<[Partial<Record<ImportColumn, Cell>>, string[]]> = [
    [{ full_name: 'سا\u0000رة' }, ['full_name']],
    [{ employee_no: '12\u000034' }, ['employee_no']],
    [{ branch: 'فرع\u0000جديد' }, ['branch']],
    [{ full_name: "'; drop table users; --" }, []],
    [{ employee_no: '%_$1' }, []],
  ];
  for (const [over, want] of table) assert.deepEqual(reasonsOf(over), want, JSON.stringify(over));
});
