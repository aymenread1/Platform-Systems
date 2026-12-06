import { z } from 'zod';

/**
 * T-26 (NFR-08): what a backup file says about itself. Written at backup time inside the
 * authenticated header (AES-GCM additional data), so it cannot be edited without the key. Table
 * names and row counts only, never row contents.
 */
export const BACKUP_FORMAT = 1;
export const backupManifestSchema = z
  .object({
    format: z.literal(BACKUP_FORMAT),
    createdAt: z.iso.datetime(),
    database: z.string().regex(/^[a-z0-9_]{1,63}$/),
    pgDump: z.string().max(200),
    tables: z.record(z.string().regex(/^[a-z0-9_]{1,63}$/), z.number().int().min(0)),
    forcedRls: z.array(z.string().regex(/^[a-z0-9_]{1,63}$/)).max(1000),
    migrations: z.array(z.string().regex(/^\d{3}_[a-z0-9_]+\.sql$/)).max(1000),
  })
  .strict();
export type BackupManifest = z.infer<typeof backupManifestSchema>;

/** FR-22: the audit log is kept at least 12 months; configuration may only raise it. */
export const AUDIT_RETENTION_MIN_MONTHS = 12;
export const auditRetentionSchema = z.coerce
  .number()
  .int()
  .min(AUDIT_RETENTION_MIN_MONTHS)
  .max(120)
  .default(AUDIT_RETENTION_MIN_MONTHS);

/** Months of audit partitions created ahead of the current one. */
export const AUDIT_PARTITIONS_AHEAD = 3;
/** A-05: a bank's data is erased 12 months after its contract ended. */
export const CONTRACT_RETENTION_MONTHS = 12;
/** A-05: certificates and their verify pages are kept 5 years from issue. */
export const CERTIFICATE_RETENTION_YEARS = 5;
/** Sign-in codes and verify hits older than this are deleted (FR-01). */
export const OTP_RETENTION_MS = 24 * 60 * 60 * 1000;
