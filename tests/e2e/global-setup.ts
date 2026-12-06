// Migrates the *_test database and seeds the integration fixtures (two banks, every role), none of
// whom has acknowledged the privacy notice yet, so the e2e run sees the FR-23 gate first, and the
// global training content (FR-24 seed, a no-op once present). T-08 adds two trainees of bank A
// used only by the placement specs (T-09: and two for the units specs), so their attempts never affect another spec.
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import { completeUnits } from '../integration/final-helpers.ts';
import {
  BANK_A,
  BANK_B,
  ensureContent,
  openDbs,
  prepare,
  reset,
  seed,
  unrestricted,
} from '../integration/helpers.ts';
import { seedReports } from './reports-seed.ts';

export const PLACEMENT_USERS = ['placement@bank-a.sa', 'placement2@bank-a.sa'] as const;
/** T-09: trainees used only by the units specs. */
export const UNITS_USERS = ['units@bank-a.sa', 'units2@bank-a.sa', 'units3@bank-a.sa'] as const;
/** T-10 / T-11: trainees used only by the vocabulary and simulator specs. */
export const VOCAB_USERS = ['vocab@bank-a.sa', 'vocab2@bank-a.sa'] as const;
export const SIM_USERS = ['sim@bank-a.sa', 'sim2@bank-a.sa'] as const;

/** T-12: trainees used only by the phrase-bank and home specs. */
export const PHRASE_USERS = ['phrases@bank-a.sa', 'phrases2@bank-a.sa'] as const;
export const HOME_USERS = ['home@bank-a.sa', 'home2@bank-a.sa'] as const;

/** T-19 / T-20: a trainee with 7 completed units, used only by the final-assessment spec. */
export const FINAL_USER = 'final@bank-a.sa';
/** T-20: a bank admin of bank A used only by the final-assessment spec (revocation). */
export const FINAL_ADMIN = 'final-admin@bank-a.sa';

/** T-23: a platform admin and a trainee used only by the content editor spec. */
export const CONTENT_ADMIN = 'content-admin@platform.sa';
export const CONTENT_USER = 'content@bank-a.sa';

/** T-24: a bank admin and a trainee of bank A used only by the data-requests spec. */
export const PDPL_ADMIN = 'pdpl-admin@bank-a.sa';
export const PDPL_USER = 'pdpl@bank-a.sa';

/** T-28: a trainee of bank A used only by the English-interface spec. */
export const I18N_USER = 'english@bank-a.sa';

/** FIX-11: a platform admin used only by the audit-log spec. */
export const AUDIT_ADMIN = 'audit-admin@platform.sa';

/** T-15 / T-16: a bank admin of bank B used only by the import spec. */
export const IMPORT_ADMIN = 'import-admin@bank-b.sa';

/** FIX-10: a trainee and a bank admin of bank A used only by the keyboard spec. */
export const KEYBOARD_USER = 'keyboard@bank-a.sa';
export const KEYBOARD_ADMIN = 'keyboard-admin@bank-a.sa';

/** Gate delta M2: a bank admin of bank A used only by the late-401 sign-out spec. */
export const SIGNOUT_ADMIN = 'signout-admin@bank-a.sa';

export default async function globalSetup(): Promise<void> {
  const dbs = openDbs();
  try {
    await prepare(dbs);
    await reset(dbs);
    await seed(dbs, { acked: false });
    await withTenant(dbs.owner, BANK_A, async (tx) => {
      const [b] = await tx`select id from branches limit 1`;
      for (const email of [
        ...PLACEMENT_USERS,
        ...UNITS_USERS,
        ...VOCAB_USERS,
        ...SIM_USERS,
        ...PHRASE_USERS,
        ...HOME_USERS,
        CONTENT_USER,
        I18N_USER,
        KEYBOARD_USER,
      ]) {
        await tx`insert into users (tenant_id, email, full_name, role, branch_id)
                 values (${BANK_A}, ${email}, 'متدرب', 'trainee', ${b?.id})`;
      }
    });
    await withTenant(
      dbs.owner,
      BANK_B,
      (tx) => tx`
      insert into users (tenant_id, email, full_name, role)
      values (${BANK_B}, ${IMPORT_ADMIN}, 'مسؤول الاستيراد', 'bank_admin')`,
    );
    await unrestricted(
      dbs,
      ['users'],
      (tx) => tx`insert into users (email, full_name, role)
                 values (${CONTENT_ADMIN}, 'محرر المحتوى', 'platform_admin'),
                        (${AUDIT_ADMIN}, 'مراجع التدقيق', 'platform_admin')`,
    );
    await ensureContent(dbs);
    const [fin] = await withTenant(dbs.owner, BANK_A, async (tx) => {
      const [b] = await tx`select id from branches limit 1`;
      return tx`insert into users (tenant_id, email, full_name, role, branch_id)
                values (${BANK_A}, ${FINAL_USER}, 'سارة الأحمد', 'trainee', ${b?.id}) returning id`;
    });
    await completeUnits(dbs, { id: String(fin?.id), bank: BANK_A }, 7);
    await withTenant(
      dbs.owner,
      BANK_A,
      (tx) => tx`insert into users (tenant_id, email, full_name, role)
                 values (${BANK_A}, ${FINAL_ADMIN}, 'مسؤولة التدريب', 'bank_admin')`,
    );
    // T-24: a trainee with some learning data, and the admin who exports and erases them.
    const [pd] = await withTenant(dbs.owner, BANK_A, async (tx) => {
      const [b] = await tx`select id from branches limit 1`;
      await tx`insert into users (tenant_id, email, full_name, role)
               values (${BANK_A}, ${PDPL_ADMIN}, 'مسؤول الخصوصية', 'bank_admin')`;
      await tx`insert into users (tenant_id, email, full_name, role)
               values (${BANK_A}, ${KEYBOARD_ADMIN}, 'مسؤول لوحة المفاتيح', 'bank_admin')`;
      await tx`insert into users (tenant_id, email, full_name, role)
               values (${BANK_A}, ${SIGNOUT_ADMIN}, 'مسؤول الخروج', 'bank_admin')`;
      return tx`insert into users (tenant_id, email, full_name, role, branch_id, employee_no)
                values (${BANK_A}, ${PDPL_USER}, 'ريم للحذف', 'trainee', ${b?.id}, 'PD-7')
                returning id`;
    });
    await completeUnits(dbs, { id: String(pd?.id), bank: BANK_A }, 2);
    // T-17 / T-18: the report specs' bank (needs the content above).
    await seedReports(dbs);
  } finally {
    await dbs.db.end();
    await dbs.owner.end();
  }
}
