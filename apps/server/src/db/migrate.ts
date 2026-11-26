import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';

export const defaultMigrationsDir = fileURLToPath(
  new URL('../../../../db/migrations', import.meta.url),
);

/** Applies pending `*.sql` files in name order, one transaction each. Returns applied names. */
export async function migrate(databaseUrl: string, dir = defaultMigrationsDir): Promise<string[]> {
  const sql = postgres(databaseUrl, { onnotice: () => undefined });
  try {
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

if (import.meta.main) {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) {
    throw new Error('MIGRATION_DATABASE_URL is required');
  }
  const applied = await migrate(url);
  console.log(applied.length ? `applied: ${applied.join(', ')}` : 'up to date');
}
