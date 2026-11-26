import { migrate } from '../../apps/server/src/db/migrate.ts';

export default async function globalSetup(): Promise<void> {
  const url = process.env.TEST_MIGRATION_DATABASE_URL;
  if (!url) throw new Error('TEST_MIGRATION_DATABASE_URL is required');
  await migrate(url);
}
