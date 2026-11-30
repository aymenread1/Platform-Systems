import type { AuditAction } from '@beh/shared';
import type { Sql, TransactionSql } from 'postgres';

type Db = Sql | TransactionSql;

export interface AuditRow {
  tenantId: string | null;
  actorId: string;
  action: AuditAction;
  target: string | null;
  ip: string;
  meta: Record<string, unknown>;
}

/**
 * Bank entry: a direct INSERT, the only privilege beh_app has on audit_log. Row-level security
 * rejects it unless `db` is a transaction scoped to `tenantId` (withTenant / inTenant).
 */
export async function insertBankRow(db: Db, r: AuditRow & { tenantId: string }): Promise<void> {
  await db`insert into audit_log (tenant_id, actor_id, action, target, ip, meta)
    values (${r.tenantId}, ${r.actorId}, ${r.action}, ${r.target}, ${r.ip},
            ${JSON.stringify(r.meta)}::text::jsonb)`;
}

/** Platform entry (no bank): the database takes actor and bank from the platform admin session. */
export async function insertPlatformRow(db: Db, session: Buffer, r: AuditRow): Promise<void> {
  await db`select audit_platform(${session}, ${r.action}, ${r.target}, ${r.ip},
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

/** Newest first, keyset by id; the database refuses any session but an active platform admin. */
export function list(sql: Sql, session: Buffer, f: ListFilter): Promise<ListedRow[]> {
  return sql<ListedRow[]>`
    select id::text as id, tenant_id, actor_id, action, target, host(ip) as ip, at, meta
    from audit_list(${session}, ${f.before}::bigint, ${f.limit}, ${f.tenant}::uuid, ${f.action})`;
}
