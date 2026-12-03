import { z } from 'zod';
import { pgString } from './text.ts';

// FR-23 (PDPL) data-subject requests, made by the bank admin for a user of the bank:
// access — GET /admin/users/:id/data-export, a JSON file of everything held about the user;
// erasure — DELETE /admin/users/:id {confirm}, an irreversible anonymisation of a trainee.

/** The name an anonymised trainee keeps (the certificate keeps the original, A-05). */
export const ANONYMIZED_NAME = 'متدرب محذوف';

/** 409: only a trainee can be anonymised; an admin or a manager is disabled instead. */
export const ANONYMIZE_ROLE = 'urn:beh:problem:anonymize-role';
/** 422: `confirm` is not the trainee's email. */
export const ANONYMIZE_CONFIRM = 'urn:beh:problem:anonymize-confirm';

/**
 * DELETE /admin/users/:id body: the trainee's email typed again (compared without regard to
 * case, nothing trimmed), so a slip of the mouse cannot erase anyone.
 */
export const anonymizeSchema = z.strictObject({ confirm: pgString().min(1).max(254) });
export type AnonymizeInput = z.infer<typeof anonymizeSchema>;

/** Rows per list in one export; a longer list is cut to its newest rows and flagged. */
export const DATA_EXPORT_CAP = 10_000;
export const DATA_EXPORT_FORMAT = 'beh-data-export';

const iso = z.string();
const json = z.unknown();

const subjectSchema = z.strictObject({
  id: z.uuid(),
  fullName: z.string(),
  email: z.string(),
  employeeNo: z.string().nullable(),
  role: z.enum(['trainee', 'manager', 'bank_admin']),
  active: z.boolean(),
  createdAt: iso,
  branch: z.strictObject({ id: z.uuid(), name: z.string() }).nullable(),
});

const listOf = <T extends z.ZodType>(item: T) => z.array(item);

/** The exported file. Ids and versions of the questions answered, never the answer key. */
export const dataExportSchema = z.strictObject({
  format: z.literal(DATA_EXPORT_FORMAT),
  version: z.literal(1),
  generatedAt: iso,
  subject: subjectSchema,
  privacyAcks: listOf(z.strictObject({ version: z.number().int(), ackedAt: iso })),
  placementAttempts: listOf(
    z.strictObject({ id: z.uuid(), answers: json, score: z.number(), level: z.string(), at: iso }),
  ),
  quizAttempts: listOf(
    z.strictObject({
      id: z.uuid(),
      unitId: z.uuid(),
      unitVersion: z.number().int(),
      answers: json,
      correct: z.number().int(),
      total: z.number().int(),
      at: iso,
    }),
  ),
  unitCompletions: listOf(
    z.strictObject({ unitId: z.uuid(), attemptId: z.uuid(), completedAt: iso }),
  ),
  vocabBoxes: listOf(z.strictObject({ termId: z.uuid(), box: z.number().int(), reviewedAt: iso })),
  scenarioAttempts: listOf(
    z.strictObject({
      id: z.uuid(),
      scenarioId: z.uuid(),
      scenarioVersion: z.number().int(),
      runId: z.uuid().nullable(),
      picks: json,
      points: z.number().int(),
      maxPoints: z.number().int(),
      score: z.number(),
      at: iso,
    }),
  ),
  scenarioRuns: listOf(
    z.strictObject({
      id: z.uuid(),
      scenarioId: z.uuid(),
      scenarioVersion: z.number().int(),
      status: z.string(),
      createdAt: iso,
      picks: json,
    }),
  ),
  finalAttempts: listOf(
    z.strictObject({
      id: z.uuid(),
      questionIds: z.array(z.uuid()),
      questionVersions: z.array(z.number().int()),
      answers: z.array(z.number().int().nullable()).nullable(),
      startedAt: iso,
      deadlineAt: iso,
      submittedAt: iso.nullable(),
      score: z.number().nullable(),
      level: z.string().nullable(),
    }),
  ),
  finalResets: listOf(z.strictObject({ at: iso })),
  reportResults: listOf(
    z.strictObject({
      itemId: z.uuid(),
      kind: z.string(),
      pct: z.number(),
      attemptId: z.uuid(),
      at: iso,
    }),
  ),
  certificate: z
    .strictObject({
      serial: z.string(),
      program: z.string(),
      level: z.string(),
      holderName: z.string(),
      issuedAt: iso,
      revokedAt: iso.nullable(),
      revokeReason: z.string().nullable(),
    })
    .nullable(),
  managedBranches: listOf(z.strictObject({ id: z.uuid(), name: z.string() })),
  importRows: listOf(
    z.strictObject({
      importId: z.uuid(),
      rowNo: z.number().int(),
      fullName: z.string(),
      email: z.string(),
      employeeNo: z.string().nullable(),
      branch: z.string().nullable(),
      role: z.string(),
    }),
  ),
  sessions: listOf(z.strictObject({ createdAt: iso, lastSeenAt: iso, expiresAt: iso })),
  signInCodes: listOf(
    z.strictObject({
      createdAt: iso,
      expiresAt: iso,
      usedAt: iso.nullable(),
      attempts: z.number().int(),
      requestedIp: z.string(),
    }),
  ),
  auditEvents: listOf(
    z.strictObject({
      action: z.string(),
      target: z.string().nullable(),
      ip: z.string().nullable(),
      at: iso,
      meta: json,
    }),
  ),
  /**
   * Audit events about the person (target `user:<id>` or their certificate), done by someone
   * else: action, target, time and meta only — never the actor or their IP.
   */
  auditAbout: listOf(
    z.strictObject({ action: z.string(), target: z.string(), at: iso, meta: json }),
  ),
  /** Lists cut to DATA_EXPORT_CAP rows (newest kept). Empty when the export is complete. */
  truncated: z.array(z.string()),
});
export type DataExport = z.infer<typeof dataExportSchema>;
