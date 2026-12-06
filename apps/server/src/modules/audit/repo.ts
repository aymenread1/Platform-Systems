import type { AuditAction } from '@beh/shared';
import type { Sql, TransactionSql } from 'postgres';

type Db = Sql | TransactionSql;

export interface AuditRow {
  action: AuditAction;
  target: string | null;
  ip: string;
  meta: Record<string, unknown>;
}

// beh_app has no privilege on audit_log (005): both writes go through SECURITY DEFINER functions
// that take actor and bank from the session row and refuse the auth.* / privacy.* actions.

/** Bank entry: actor and bank come from the bank user's session. */
export async function insertBankRow(
  db: Db,
  session: Buffer,
  now: Date,
  r: AuditRow,
): Promise<void> {
  await db`select audit_bank(${session}, ${now}, ${r.action}, ${r.target}, ${r.ip},
                             ${JSON.stringify(r.meta)}::text::jsonb)`;
}

/** Platform entry (no bank): actor comes from the platform admin session. */
export async function insertPlatformRow(
  db: Db,
  session: Buffer,
  now: Date,
  r: AuditRow,
): Promise<void> {
  await db`select audit_platform(${session}, ${now}, ${r.action}, ${r.target}, ${r.ip},
                                 ${JSON.stringify(r.meta)}::text::jsonb)`;
}

export interface ListedRow {
  id: string;
  tenant_id: string | null;
  actor_id: string | null;
  action: string;
  target: string | null;
  ip: string | null;
  at: Date;
  meta: Record<string, unknown>;
}

export interface ListFilter {
  before: string | null;
  limit: number;
  tenant: string | null;
  action: string | null;
}

/** Newest first, keyset by id; the database refuses any session but a valid platform admin's. */
export function list(sql: Sql, session: Buffer, now: Date, f: ListFilter): Promise<ListedRow[]> {
  return sql<ListedRow[]>`
    select id::text as id, tenant_id, actor_id, action, target, host(ip) as ip, at, meta
    from audit_list(${session}, ${f.before}::bigint, ${f.limit}, ${f.tenant}::uuid, ${f.action},
                    ${now})`;
}
