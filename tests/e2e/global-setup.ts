// Migrates the *_test database and seeds the integration fixtures (two banks, every role), none of
// whom has acknowledged the privacy notice yet, so the e2e run sees the FR-23 gate first, and the
// global training content (FR-24 seed, a no-op once present).
import { ensureContent, openDbs, prepare, reset, seed } from '../integration/helpers.ts';

export default async function globalSetup(): Promise<void> {
  const dbs = openDbs();
  try {
    await prepare(dbs);
    await reset(dbs);
    await seed(dbs, { acked: false });
    await ensureContent(dbs);
  } finally {
    await dbs.db.end();
    await dbs.owner.end();
  }
}
