import type { TenantCreate, TenantUpdate } from '@beh/shared';
import type { Sql } from 'postgres';

// FR-04: every call goes through a SECURITY DEFINER function of 011_tenant_admin.sql, which checks
// the platform admin session itself, scopes itself to one bank and writes the audit row in the
// same transaction. The app role holds no other privilege on tenants than in 001.

/** Who acts: the session id (checked by the database), the clock and the client address. */
export interface Actor {
  session: Buffer;
  now: Date;
  ip: string;
}

export interface TenantRow {
  id: string;
  slug: string;
  name_ar: string;
  name_en: string;
  seat_limit: number;
  active: boolean;
  created_at: Date;
  seats_used: number;
}

/** Bank and first bank_admin in one statement (atomic); returns the new bank's id. */
export async function create(sql: Sql, a: Actor, t: TenantCreate): Promise<string> {
  const [row] = await sql<Array<{ id: string }>>`
    select platform_tenant_create(${a.session}, ${a.now}, ${a.ip}::inet, ${t.slug}, ${t.nameAr},
                                  ${t.nameEn}, ${t.seatLimit}, ${t.adminEmail}) as id`;
  return (row as { id: string }).id;
}

/** Every bank with its seats in use, oldest first. O(b · (log n + k)). */
export function list(sql: Sql, a: Actor): Promise<TenantRow[]> {
  return sql<TenantRow[]>`select * from platform_tenant_list(${a.session}, ${a.now})`;
}

/** Names and seat limit; false when no bank has that id. */
export async function update(sql: Sql, a: Actor, id: string, t: TenantUpdate): Promise<boolean> {
  const [row] = await sql<Array<{ ok: boolean }>>`
    select platform_tenant_update(${a.session}, ${a.now}, ${a.ip}::inet, ${id}, ${t.nameAr},
                                  ${t.nameEn}, ${t.seatLimit}) as ok`;
  return row?.ok === true;
}

/** Disable or enable; false when no bank has that id. */
export async function setActive(sql: Sql, a: Actor, id: string, active: boolean): Promise<boolean> {
  const [row] = await sql<Array<{ ok: boolean }>>`
    select platform_tenant_set_active(${a.session}, ${a.now}, ${a.ip}::inet, ${id}, ${active}) as ok`;
  return row?.ok === true;
}
