// Migrates the *_test database and seeds the integration fixtures (two banks, every role), none of
// whom has acknowledged the privacy notice yet, so the e2e run sees the FR-23 gate first.
import { openDbs, prepare, reset, seed } from '../integration/helpers.ts';

export default async function globalSetup(): Promise<void> {
  const dbs = openDbs();
  try {
    await prepare(dbs);
    await reset(dbs);
    await seed(dbs, { acked: false });
  } finally {
    await dbs.db.end();
    await dbs.owner.end();
  }
}
