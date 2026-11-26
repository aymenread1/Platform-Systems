// Entry point for `npm run db:migrate`. Runs as the migration owner role, never as the app role.
import { migrate } from './migrate.ts';

const url = process.env.MIGRATION_DATABASE_URL;
if (!url) {
  console.error('MIGRATION_DATABASE_URL is required');
  process.exit(1);
}
const applied = await migrate(url);
console.log(applied.length ? `applied: ${applied.join(', ')}` : 'up to date');
