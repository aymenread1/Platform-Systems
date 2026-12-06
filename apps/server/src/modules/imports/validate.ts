import { type BankRole, type ImportReason, importFields } from '@beh/shared';
import { type Cell, FORMULA_CELL } from './file-error.ts';
import type { ImportRecord } from './parse.ts';

// FR-07 row rules, pure and O(n) overall (Maps and Sets, no nested loops over rows):
// 1. checkRow: each cell trimmed, then the FR-06 field rules (shared schemas); platform_admin is
//    its own reason; a trainee needs a branch; a formula cell (XLSX) or text in an extra column
//    refuses the row. Text that merely starts with = + - @ is kept as typed (never evaluated).
// 2. resolve: what depends on other rows and on the bank — an address used twice in the file
//    refuses every row that uses it (the admin decides which one is right); an address registered
//    anywhere on the platform is refused without saying where; the branch cell matches an active
//    branch by name, else by code (case-insensitive), an archived branch's name is refused, and
//    anything else is a new branch (2–120 characters) created on commit. Run again at commit.

/** Stored text is capped so a huge invalid cell cannot bloat the preview. */
const SHOWN = 300;

export interface RowDraft {
  row: number;
  fullName: string;
  email: string;
  role: string;
  branch: string | null;
  employeeNo: string | null;
  reasons: ImportReason[];
}

const text = (c: Cell) => (c === FORMULA_CELL ? '' : c.trim());

function field<T>(
  schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
  value: string,
  reason: ImportReason,
  reasons: Set<ImportReason>,
): T | null {
  const out = schema.safeParse(value);
  if (out.success) return out.data;
  reasons.add(reason);
  return null;
}

/** One row on its own. O(cells). */
export function checkRow(rec: ImportRecord): RowDraft {
  const reasons = new Set<ImportReason>();
  const c = rec.cells;
  if (Object.values(c).includes(FORMULA_CELL)) reasons.add('formula');
  if (rec.extra) reasons.add('columns');
  const name = field(importFields.fullName, text(c.full_name), 'full_name', reasons);
  const email = field(importFields.email, text(c.email), 'email', reasons);
  const roleText = text(c.role).toLowerCase();
  const platform = roleText === 'platform_admin';
  if (platform) reasons.add('role_platform');
  const role: BankRole | null = platform
    ? null
    : field(importFields.role, roleText, 'role', reasons);
  const branch = text(c.branch) || null;
  const empText = text(c.employee_no);
  const employeeNo = empText
    ? field(importFields.employeeNo, empText, 'employee_no', reasons)
    : null;
  if (role === 'trainee' && branch === null) reasons.add('branch_required');
  return {
    row: rec.row,
    fullName: (name ?? text(c.full_name)).slice(0, SHOWN),
    email: (email ?? text(c.email)).slice(0, SHOWN),
    role: (role ?? roleText).slice(0, SHOWN),
    branch: branch?.slice(0, SHOWN) ?? null,
    employeeNo: (employeeNo ?? (empText || null))?.slice(0, SHOWN) ?? null,
    reasons: [...reasons],
  };
}

export interface BranchRef {
  id: string;
  name: string;
  code: string | null;
  archived: boolean;
}

export interface Resolved {
  rows: RowDraft[];
  /** New branches to create, by lower-cased name → the name as first written. */
  newBranches: Map<string, string>;
  /** Active trainees the valid rows add. */
  seatsNeeded: number;
}

export const branchKey = (s: string) => s.trim().toLowerCase();

/** Branch lookup by name (all, archived included) and by code (active only; a shared code → null). */
export function branchIndex(branches: readonly BranchRef[]) {
  const byName = new Map<string, BranchRef>();
  const byCode = new Map<string, BranchRef | null>();
  for (const b of branches) {
    byName.set(branchKey(b.name), b);
    if (b.code === null || b.archived) continue;
    const k = branchKey(b.code);
    byCode.set(k, byCode.has(k) ? null : b);
  }
  return {
    /** The branch `cell` names: a BranchRef, null when the code is ambiguous, undefined if new. */
    find(cell: string): BranchRef | null | undefined {
      const k = branchKey(cell);
      return byName.get(k) ?? byCode.get(k);
    },
  };
}

/** Rules across rows and against the bank (see 2. above). O(n). */
export function resolve(
  drafts: readonly RowDraft[],
  branches: readonly BranchRef[],
  taken: ReadonlySet<string>,
): Resolved {
  const uses = new Map<string, number>();
  for (const d of drafts) {
    if (!d.reasons.includes('email')) uses.set(d.email, (uses.get(d.email) ?? 0) + 1);
  }
  const index = branchIndex(branches);
  const newBranches = new Map<string, string>();
  let seatsNeeded = 0;
  const rows = drafts.map((d) => {
    const reasons = new Set(d.reasons);
    if ((uses.get(d.email) ?? 0) > 1) reasons.add('email_duplicate');
    if (taken.has(d.email)) reasons.add('email_taken');
    const found = d.branch === null ? undefined : index.find(d.branch);
    if (found === null) reasons.add('branch');
    if (found?.archived) reasons.add('branch_archived');
    const fresh = d.branch !== null && found === undefined;
    if (fresh && !importFields.branchName.safeParse(d.branch).success) reasons.add('branch');
    if (reasons.size === 0) {
      if (fresh) {
        const k = branchKey(d.branch as string);
        if (!newBranches.has(k)) newBranches.set(k, d.branch as string);
      }
      if (d.role === 'trainee') seatsNeeded++;
    }
    return { ...d, reasons: [...reasons] };
  });
  return { rows, newBranches, seatsNeeded };
}
