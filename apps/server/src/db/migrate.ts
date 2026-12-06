import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';

export const defaultMigrationsDir = fileURLToPath(
  new URL('../../../../db/migrations', import.meta.url),
);

// Session-level advisory lock key so concurrent runners (two app instances) apply each file once.
const LOCK_KEY = 0x62656831; // "beh1"

/** Applies pending `*.sql` files in name order, one transaction each. Returns applied names. */
export async function migrate(databaseUrl: string, dir = defaultMigrationsDir): Promise<string[]> {
  // max: 1 keeps the lock, the bookkeeping and every migration on the same connection.
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => undefined });
  try {
    await sql`select pg_advisory_lock(${LOCK_KEY})`;
    const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
    const [table] =
      await sql`select to_regclass('public.schema_migrations') is not null as present`;
    const done = new Set<string>();
    if (table?.present) {
      for (const row of await sql`select name from schema_migrations`) done.add(String(row.name));
    }
    const applied: string[] = [];
    for (const name of files.filter((f) => !done.has(f))) {
      const text = await readFile(path.join(dir, name), 'utf8');
      await sql.begin(async (tx) => {
        await tx.unsafe(text);
        await tx`insert into schema_migrations (name) values (${name})`;
      });
      applied.push(name);
    }
    await sql`grant usage on schema public to beh_app`;
    return applied;
  } finally {
    await sql.end({ timeout: 5 });
  }
}
