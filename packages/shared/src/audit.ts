import { z } from 'zod';
import { uuidSchema } from './tenant.ts';

/**
 * FR-22: every action the audit log may record. Sign-in, logout and privacy rows are written by
 * the database functions (004_audit_privacy.sql); the rest by later tasks through `audit()`.
 */
export const auditActionSchema = z.enum([
  'auth.login.success',
  'auth.login.failure',
  'auth.login.failure_repeat',
  'auth.logout',
  'privacy.ack',
  'placement.submit',
  'quiz.submit',
  'scenario.submit',
  'user.create',
  'user.update',
  'user.disable',
  'user.enable',
  'user.import',
  'import.upload',
  'import.commit',
  'report.export',
  'final.start',
  'final.submit',
  'certificate.issue',
  'certificate.revoke',
  'certificate.download',
  'final.reset',
  'content.create',
  'content.update',
  'content.publish',
  'content.archive',
  'content.delete',
  'content.reorder',
  'tenant.create',
  'tenant.update',
  'tenant.disable',
  'tenant.enable',
  'branch.create',
  'branch.update',
  'branch.archive',
  'branch.managers',
  'data.export',
  'data.erase',
  'ops.retention',
  'ops.purge.bank',
]);
export type AuditAction = z.infer<typeof auditActionSchema>;

/** The resource acted on, as `kind:id` (e.g. `user:<uuid>`). Ids only, never names or emails. */
export const auditTargetSchema = z.string().regex(/^[a-z_]{1,19}:[A-Za-z0-9_.:-]{1,80}$/);

// Meta carries ids, codes and counts only: no spaces, no '@', no Arabic, so no names or emails.
const metaValue = z.union([
  z.string().regex(/^[A-Za-z0-9_.:-]{0,64}$/),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
const PII_KEY = /email|name|phone|mobile|employee|national|iqama|address|code_hash|otp/i;
export const auditMetaSchema = z
  .record(z.string().regex(/^[a-z][A-Za-z0-9_]{0,31}$/), metaValue)
  .refine((m) => Object.keys(m).length <= 10, 'at most 10 keys')
  .refine((m) => !Object.keys(m).some((k) => PII_KEY.test(k)), 'personal data key');

export const auditEntrySchema = z.strictObject({
  action: auditActionSchema,
  target: auditTargetSchema.optional(),
  meta: auditMetaSchema.optional(),
});
export type AuditEntry = z.input<typeof auditEntrySchema>;

const MAX_ID = 9223372036854775807n;

/** GET /api/v1/platform/audit query: keyset `before` id, limit 1–100 (default 50), filters. */
export const auditQuerySchema = z.strictObject({
  before: z
    .string()
    .regex(/^[1-9][0-9]{0,18}$/)
    .refine((s) => BigInt(s) <= MAX_ID)
    .optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]{0,2}$/)
    .transform(Number)
    .refine((n) => n <= 100)
    .default(50),
  tenant: uuidSchema.optional(),
  action: auditActionSchema.optional(),
});
export type AuditQuery = z.infer<typeof auditQuerySchema>;

export const auditItemSchema = z.strictObject({
  id: z.string(),
  tenantId: z.uuid().nullable(),
  actorId: z.uuid().nullable(),
  action: z.string(),
  target: z.string().nullable(),
  ip: z.string().nullable(),
  at: z.string(),
  meta: z.record(z.string(), z.unknown()),
});
export const auditListResponseSchema = z.strictObject({
  items: z.array(auditItemSchema),
  nextBefore: z.string().nullable(),
});
export type AuditListResponse = z.infer<typeof auditListResponseSchema>;
