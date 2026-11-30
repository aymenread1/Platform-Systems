// Migrates the *_test database and seeds the integration fixtures (two banks, every role), none of
// whom has acknowledged the privacy notice yet, so the e2e run sees the FR-23 gate first, and the
// global training content (FR-24 seed, a no-op once present). T-08 adds two trainees of bank A
// used only by the placement specs, so their attempts never affect another spec.
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import { BANK_A, ensureContent, openDbs, prepare, reset, seed } from '../integration/helpers.ts';

export const PLACEMENT_USERS = ['placement@bank-a.sa', 'placement2@bank-a.sa'] as const;

export default async function globalSetup(): Promise<void> {
  const dbs = openDbs();
  try {
    await prepare(dbs);
    await reset(dbs);
    await seed(dbs, { acked: false });
    await withTenant(dbs.owner, BANK_A, async (tx) => {
      const [b] = await tx`select id from branches limit 1`;
      for (const email of PLACEMENT_USERS) {
        await tx`insert into users (tenant_id, email, full_name, role, branch_id)
                 values (${BANK_A}, ${email}, 'متدرب', 'trainee', ${b?.id})`;
      }
    });
    await ensureContent(dbs);
  } finally {
    await dbs.db.end();
    await dbs.owner.end();
  }
}
