import { tenantIdSchema } from '@beh/shared';
import type { Sql, TransactionSql } from 'postgres';

export class InvalidTenantError extends Error {
  constructor() {
    super('invalid tenant id');
    this.name = 'InvalidTenantError';
  }
}

/**
 * Runs `fn` in a transaction scoped to one bank. Row-level security uses
 * `app.tenant_id`, set with is_local = true so it ends with the transaction
 * and never leaks to the next user of the pooled connection.
 * The id must come from the session, never from request input.
 */
export async function withTenant<T>(
  sql: Sql,
  tenantId: string,
  fn: (tx: TransactionSql) => Promise<T>,
): Promise<T> {
  const parsed = tenantIdSchema.safeParse(tenantId);
  if (!parsed.success) throw new InvalidTenantError();
  const id = parsed.data;
  return (await sql.begin(async (tx) => {
    await tx`select set_config('app.tenant_id', ${id}, true)`;
    return fn(tx);
  })) as T;
}
