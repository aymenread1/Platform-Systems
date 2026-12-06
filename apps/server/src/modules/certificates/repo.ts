import type { Sql, TransactionSql } from 'postgres';

// Certificates (016_final_certificates.sql). Bank-side functions run inside the caller's tenant
// transaction (RLS: the session's bank only); `verify` is the one public lookup, through the
// certificate_verify function, which returns public fields only.

export interface CertificateRow {
  id: string;
  user_id: string;
  serial: string;
  holder_name: string;
  level: string;
  issued_at: Date;
  revoked_at: Date | null;
  revoke_reason: string | null;
  verify_token_hash: Buffer;
}

const COLUMNS = `id, user_id, serial, holder_name, level, issued_at, revoked_at, revoke_reason,
                 verify_token_hash`;

export async function ofUser(
  tx: TransactionSql,
  userId: string,
  program: string,
): Promise<CertificateRow | undefined> {
  const [row] = await tx<CertificateRow[]>`
    select ${tx.unsafe(COLUMNS)} from certificates
    where user_id = ${userId} and program = ${program}`;
  return row;
}

/** The certificate, locked until the transaction ends (one revocation at a time). */
export async function lockById(
  tx: TransactionSql,
  id: string,
): Promise<CertificateRow | undefined> {
  const [row] = await tx<CertificateRow[]>`
    select ${tx.unsafe(COLUMNS)} from certificates where id = ${id} for update`;
  return row;
}

export interface NewCertificate {
  id: string;
  tenantId: string;
  userId: string;
  program: string;
  tokenHash: Buffer;
  holderName: string;
  level: string;
  attemptId: string;
  at: Date;
}

/**
 * Inserts the certificate (the trigger assigns the serial). UNIQUE (user_id, program) is the
 * backstop of the service's per-user lock: a second one fails (23505 → 409 FINAL_CERTIFIED) and
 * rolls the whole submission back.
 */
export async function insert(tx: TransactionSql, c: NewCertificate): Promise<CertificateRow> {
  const rows = await tx<CertificateRow[]>`
    insert into certificates (id, tenant_id, user_id, program, verify_token_hash, holder_name,
                              level, attempt_id, issued_at)
    values (${c.id}, ${c.tenantId}, ${c.userId}, ${c.program}, ${c.tokenHash}, ${c.holderName},
            ${c.level}, ${c.attemptId}, ${c.at})
    returning ${tx.unsafe(COLUMNS)}`;
  return rows[0] as CertificateRow;
}

/** The user's name now (the certificate keeps it as a snapshot). */
export async function nameOf(tx: TransactionSql, userId: string): Promise<string> {
  const [row] = await tx<Array<{ full_name: string }>>`
    select full_name from users where id = ${userId}`;
  return (row as { full_name: string }).full_name;
}

export async function revoke(
  tx: TransactionSql,
  id: string,
  reason: string,
  at: Date,
): Promise<CertificateRow> {
  const rows = await tx<CertificateRow[]>`
    update certificates set revoked_at = ${at}, revoke_reason = ${reason}
    where id = ${id} returning ${tx.unsafe(COLUMNS)}`;
  return rows[0] as CertificateRow;
}

/**
 * The trainee (active or not, never an anonymised one, FR-23) of the session's bank, or undefined
 * for any other user.
 */
export async function trainee(
  tx: TransactionSql,
  userId: string,
): Promise<{ id: string; full_name: string } | undefined> {
  const [row] = await tx<Array<{ id: string; full_name: string }>>`
    select id, full_name from users
    where id = ${userId} and role = 'trainee' and anonymized_at is null`;
  return row;
}

export interface PublicRow {
  holder_name: string;
  program: string;
  serial: string;
  issued_at: Date;
  revoked: boolean;
}

/** FR-20: one probe of the unique hash index, whatever the token. */
export async function verify(sql: Sql, hash: Buffer): Promise<PublicRow | undefined> {
  const [row] = await sql<PublicRow[]>`
    select holder_name, program, serial, issued_at, revoked from certificate_verify(${hash})`;
  return row;
}
