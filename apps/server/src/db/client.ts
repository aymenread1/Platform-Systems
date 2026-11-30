import postgres, { type Sql } from 'postgres';

/**
 * The app's pool. statement_timeout is a startup parameter of every connection, so a runaway or
 * lock-stuck query is cancelled by the server (SQLSTATE 57014) instead of holding a connection.
 */
export function connectDb(url: string, statementTimeoutMs = 5000): Sql {
  return postgres(url, { connection: { statement_timeout: statementTimeoutMs } });
}
