import { z } from 'zod';
import { emailSchema } from './auth.ts';
import { textField } from './tenants.ts';
import { bankRoleSchema } from './users.ts';

// FR-07: user import from CSV/XLSX. The file is checked whole first (type, size, header, rows),
// then every row with the FR-06 field rules; the preview is stored server-side and applied later
// in one transaction (all valid rows or nothing).

/** NFR-03 limits: 5 MiB and 5,000 data rows (the header row is not counted). */
export const IMPORT_MAX_BYTES = 5 * 1024 * 1024;
export const IMPORT_MAX_ROWS = 5000;
/** How long a preview may be committed. */
export const IMPORT_TTL_MS = 60 * 60 * 1000;
/** Error rows per preview page. */
export const IMPORT_PAGE_MAX = 100;
/** New branch names listed in a preview (the count is always exact). */
export const IMPORT_NEW_BRANCHES_SHOWN = 100;

/** The required header, in the template's order (any order is accepted, case-insensitive). */
export const IMPORT_COLUMNS = ['full_name', 'email', 'role', 'branch', 'employee_no'] as const;
export type ImportColumn = (typeof IMPORT_COLUMNS)[number];

/** Why a whole file is refused (422, problem type `urn:beh:problem:import-<code>`). */
export const IMPORT_FILE_ERRORS = [
  'type',
  'encoding',
  'malformed',
  'empty',
  'header',
  'no-rows',
  'too-many-rows',
  'too-many-cells',
  'macro',
] as const;
export type ImportFileError = (typeof IMPORT_FILE_ERRORS)[number];
export const importFileProblem = (code: ImportFileError) => `urn:beh:problem:import-${code}`;

/** 409 answers of the commit. */
export const IMPORT_EXPIRED = 'urn:beh:problem:import-expired';
export const IMPORT_STALE = 'urn:beh:problem:import-stale';
export const IMPORT_NOTHING = 'urn:beh:problem:import-nothing';

/** Why one row is refused; a row may have several reasons. */
export const importReasonSchema = z.enum([
  'full_name',
  'email',
  'email_duplicate',
  'email_taken',
  'role',
  'role_platform',
  'branch',
  'branch_required',
  'branch_archived',
  'employee_no',
  'formula',
  'columns',
]);
export type ImportReason = z.infer<typeof importReasonSchema>;

/** FR-06 field rules applied to one import row (cells are trimmed first). */
export const importFields = {
  fullName: textField(2, 100),
  email: emailSchema,
  role: bankRoleSchema,
  /** A new branch's name; an existing branch may also be named by its code. */
  branchName: textField(2, 120),
  employeeNo: textField(1, 30),
} as const;

export const importErrorRowSchema = z.strictObject({
  /** The spreadsheet row number (the header is row 1). */
  row: z.number().int(),
  fullName: z.string(),
  email: z.string(),
  reasons: z.array(importReasonSchema),
});
export type ImportErrorRow = z.infer<typeof importErrorRowSchema>;

export const importPreviewSchema = z.strictObject({
  id: z.uuid(),
  status: z.enum(['pending', 'committed', 'expired']),
  expiresAt: z.string(),
  total: z.number().int(),
  valid: z.number().int(),
  invalid: z.number().int(),
  newBranches: z.strictObject({ count: z.number().int(), names: z.array(z.string()) }),
  /** Seats now in use, the limit, and the active trainees the valid rows would add. */
  seats: z.strictObject({
    used: z.number().int(),
    limit: z.number().int(),
    needed: z.number().int(),
  }),
  errors: z.strictObject({
    items: z.array(importErrorRowSchema),
    total: z.number().int(),
    offset: z.number().int(),
    limit: z.number().int(),
  }),
  /** Set once committed: users and branches created. */
  result: z.strictObject({ created: z.number().int(), branches: z.number().int() }).nullable(),
});
export type ImportPreview = z.infer<typeof importPreviewSchema>;

const intParam = (max: number) =>
  z
    .string()
    .regex(/^(0|[1-9][0-9]{0,4})$/)
    .transform(Number)
    .refine((n) => n <= max);

/** GET /admin/imports/:id: one page of error rows. */
export const importPageSchema = z.strictObject({
  offset: intParam(IMPORT_MAX_ROWS).default(0),
  limit: intParam(IMPORT_PAGE_MAX)
    .refine((n) => n >= 1)
    .default(50),
});
export type ImportPage = z.infer<typeof importPageSchema>;

/**
 * A cell that a spreadsheet would run as a formula (= + - @, or a leading tab / CR). Import keeps
 * such text as typed and never evaluates it; any CSV the platform writes prefixes it with `'`.
 */
export const FORMULA_START = /^[=+\-@\t\r]/;

/** One CSV cell (RFC 4180), with formula-like text neutralised by a leading `'`. O(n). */
export function csvCell(value: string): string {
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** The downloadable template: the header and one example row, UTF-8 with BOM for Excel. */
export function importTemplate(): string {
  const rows = [
    [...IMPORT_COLUMNS],
    ['سارة أحمد', 'sara.ahmed@bank.sa', 'trainee', 'فرع العليا', '10234'],
  ];
  return `﻿${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
}
