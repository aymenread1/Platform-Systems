import type { Sql } from 'postgres';

/**
 * FR-23: records the session user's acknowledgement through privacy_ack() (004), which takes the
 * user and bank from the session row and audits a new acknowledgement. true = newly recorded,
 * false = already recorded, null = the session no longer exists.
 */
export async function ack(
  sql: Sql,
  session: Buffer,
  version: number,
  ip: string,
): Promise<boolean | null> {
  const [r] = await sql<[{ created: boolean | null }]>`
    select privacy_ack(${session}, ${version}::smallint, ${ip}) as created`;
  return r.created;
}
