// Entry point for `npm run db:seed` (FR-24). Runs as the migration owner, after `npm run db:migrate`.
import postgres from 'postgres';
import { readSeed, seedContent } from './content-seed.ts';

const url = process.env.MIGRATION_DATABASE_URL;
if (!url) {
  console.error('MIGRATION_DATABASE_URL is required');
  process.exit(1);
}
const items = await readSeed();
const sql = postgres(url, { max: 1, onnotice: () => undefined });
try {
  const added = await seedContent(sql, items);
  console.log(`content: ${added} new of ${items.length} items`);
} finally {
  await sql.end({ timeout: 5 });
}
