import {
  type AdminFinal,
  adminFinalSchema,
  type Certificate,
  certificateSchema,
  PROGRAM,
  PROGRAM_NAME_AR,
  PROGRAM_NAME_EN,
} from '@beh/shared';
import type { TransactionSql } from 'postgres';
import * as finalRepo from '../final/repo.ts';
import { rules } from '../final/service.ts';
import * as repo from './repo.ts';
import { CertificateKeyRetiredError, type CertKeys, holderToken } from './token.ts';

/**
 * The holder's certificate with its id and the re-derived verify path, or null. One query.
 * Throws CertificateKeyRetiredError when no configured key re-derives its link.
 */
export async function ofHolder(
  tx: TransactionSql,
  userId: string,
  keys: CertKeys,
): Promise<{ id: string; certificate: Certificate } | null> {
  const c = await repo.ofUser(tx, userId, PROGRAM);
  if (!c) return null;
  const token = holderToken(keys, c.id, c.verify_token_hash);
  if (!token) throw new CertificateKeyRetiredError();
  const certificate = certificateSchema.parse({
    serial: c.serial,
    programAr: PROGRAM_NAME_AR,
    programEn: PROGRAM_NAME_EN,
    holderName: c.holder_name,
    level: c.level,
    issuedAt: c.issued_at.toISOString(),
    revoked: c.revoked_at !== null,
    verifyPath: `/verify/${token}`,
  });
  return { id: c.id, certificate };
}

/** GET /learn/certificate: the holder's certificate, or null. */
export async function forHolder(
  tx: TransactionSql,
  userId: string,
  keys: CertKeys,
): Promise<Certificate | null> {
  return (await ofHolder(tx, userId, keys))?.certificate ?? null;
}

/** GET /admin/users/:id/final: undefined for anyone but a trainee of the session's bank. */
export async function adminFinal(
  tx: TransactionSql,
  userId: string,
  now: Date,
): Promise<AdminFinal | undefined> {
  if (!(await repo.trainee(tx, userId))) return undefined;
  const attempts = await finalRepo.attemptsOf(tx, userId);
  const r = rules(attempts, await finalRepo.lastReset(tx, userId), 0, false, now);
  const c = await repo.ofUser(tx, userId, PROGRAM);
  return adminFinalSchema.parse({
    attemptsUsed: r.attemptsUsed,
    attemptsLeft: r.attemptsLeft,
    certificate: c
      ? {
          id: c.id,
          serial: c.serial,
          level: c.level,
          issuedAt: c.issued_at.toISOString(),
          revokedAt: c.revoked_at?.toISOString() ?? null,
          revokeReason: c.revoke_reason,
        }
      : null,
  });
}

/**
 * POST /admin/users/:id/final-reset (FR-18): the trainee's attempts so far stop counting
 * against the 3 (the 24 h gap after the latest one still applies). Under the trainee's lock, so
 * it never interleaves with a start. undefined for anyone but a trainee of the bank.
 */
export async function reset(
  tx: TransactionSql,
  who: { tenantId: string; actorId: string },
  userId: string,
  now: Date,
): Promise<AdminFinal | undefined> {
  if (!(await repo.trainee(tx, userId))) return undefined;
  await finalRepo.lockUser(tx, userId);
  await finalRepo.insertReset(tx, {
    tenantId: who.tenantId,
    userId,
    actorId: who.actorId,
    at: now,
  });
  return adminFinal(tx, userId, now);
}

export type RevokeOutcome = 'notFound' | 'revoked' | { id: string; serial: string };

/** POST /admin/certificates/:id/revoke (FR-19): once; the verify page then shows «ملغاة». */
export async function revoke(
  tx: TransactionSql,
  id: string,
  reason: string,
  now: Date,
): Promise<RevokeOutcome> {
  const c = await repo.lockById(tx, id);
  if (!c) return 'notFound';
  if (c.revoked_at) return 'revoked';
  const row = await repo.revoke(tx, id, reason, now);
  return { id: row.id, serial: row.serial };
}
