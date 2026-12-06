import { z } from 'zod';
import { emailSchema } from './auth.ts';
import { uuidSchema } from './tenant.ts';
import { textField } from './tenants.ts';
import { pgString } from './text.ts';

/** FR-05: branch name 2–120 (unique in the bank), optional code. */
export const branchCodeSchema = z.string().regex(/^[A-Za-z0-9_-]{1,20}$/);
export const branchInputSchema = z.strictObject({
  name: textField(2, 120),
  code: branchCodeSchema.nullable().default(null),
});
export type BranchInput = z.input<typeof branchInputSchema>;

/** PUT /admin/branches/:id/managers: the whole set of managers of the branch (0–50, distinct). */
export const BRANCH_MANAGERS_MAX = 50;
export const branchManagersSchema = z.strictObject({
  userIds: z
    .array(uuidSchema)
    .max(BRANCH_MANAGERS_MAX)
    .refine((ids) => new Set(ids).size === ids.length, 'duplicate id'),
});

export const personSchema = z.strictObject({ id: z.uuid(), fullName: z.string() });
export const branchSchema = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  code: z.string().nullable(),
  /** Active trainees of the branch. */
  trainees: z.number().int(),
  managers: z.array(personSchema),
});
export type Branch = z.infer<typeof branchSchema>;
export const branchListSchema = z.strictObject({ items: z.array(branchSchema) });
export type BranchList = z.infer<typeof branchListSchema>;

/** FR-06: the roles a bank admin may give; platform_admin is not one of them. */
export const bankRoleSchema = z.enum(['trainee', 'manager', 'bank_admin']);
export type BankRole = z.infer<typeof bankRoleSchema>;

/** POST /admin/users and PUT /admin/users/:id (a full replacement of the editable fields). */
export const userInputSchema = z
  .strictObject({
    fullName: textField(2, 100),
    email: emailSchema,
    role: bankRoleSchema,
    branchId: uuidSchema.nullable().default(null),
    employeeNo: textField(1, 30).nullable().default(null),
  })
  .refine((u) => u.role !== 'trainee' || u.branchId !== null, {
    message: 'a trainee needs a branch',
    path: ['branchId'],
  });
export type UserInput = z.infer<typeof userInputSchema>;

export const userSchema = z.strictObject({
  id: z.uuid(),
  fullName: z.string(),
  email: z.string(),
  role: bankRoleSchema,
  branchId: z.uuid().nullable(),
  branchName: z.string().nullable(),
  employeeNo: z.string().nullable(),
  active: z.boolean(),
});
export type User = z.infer<typeof userSchema>;

export const USER_PAGE_MAX = 100;
export const USER_OFFSET_MAX = 100_000;
const intParam = (max: number) =>
  z
    .string()
    .regex(/^(0|[1-9][0-9]{0,5})$/)
    .transform(Number)
    .refine((n) => n <= max);

/** GET /admin/users: search in name, email and employee number; filters; offset paging. */
export const userQuerySchema = z.strictObject({
  q: pgString().trim().max(100).optional(),
  branch: uuidSchema.optional(),
  role: bankRoleSchema.optional(),
  active: z.enum(['true', 'false']).optional(),
  offset: intParam(USER_OFFSET_MAX).default(0),
  limit: intParam(USER_PAGE_MAX)
    .refine((n) => n >= 1)
    .default(25),
});
export type UserQuery = z.infer<typeof userQuerySchema>;

export const userListSchema = z.strictObject({
  items: z.array(userSchema),
  total: z.number().int(),
  offset: z.number().int(),
  limit: z.number().int(),
  seats: z.strictObject({ used: z.number().int(), limit: z.number().int() }),
});
export type UserList = z.infer<typeof userListSchema>;
