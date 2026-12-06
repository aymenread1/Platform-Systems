// T-17 / T-18: a bank of its own for the report specs — four branches, a manager of two of them,
// a manager of one empty branch, a bank admin, and 14 trainees with completions, quiz and
// simulator results and placement levels (some lagging), all written as the owner.
import { randomUUID } from 'node:crypto';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import type { Dbs } from '../integration/helpers.ts';

export const REPORT_BANK = '7a0c4e2b-1d3f-4b5a-9c8d-2e6f0a1b3c4d';
export const REPORT_MANAGER = 'manager@bank-r.sa';
export const REPORT_EMPTY_MANAGER = 'empty-manager@bank-r.sa';
export const REPORT_ADMIN = 'admin@bank-r.sa';
/** T-28: a second manager of the same two branches, used only by the English-interface spec. */
export const REPORT_MANAGER_EN = 'manager-en@bank-r.sa';
/** FIX-10: a third manager of the same two branches, used only by the keyboard spec. */
export const REPORT_MANAGER_KB = 'manager-kb@bank-r.sa';
const BRANCHES = ['فرع العليا', 'فرع الملز', 'فرع جدة', 'فرع الدمام'] as const;
const NAMES = ['سارة', 'خالد', 'نورة', 'فهد', 'ريم', 'عبدالله', 'هند'] as const;
const LEVELS = ['A2', 'B1', 'B2', 'C1'] as const;

export async function seedReports({ owner }: Dbs): Promise<void> {
  const units = (
    await owner`select id from content_published where kind = 'unit'
                             order by position, id`
  ).map((r) => String(r.id));
  const [scenario] = await owner`select id from content_published where kind = 'scenario'
                                 order by position, id limit 1`;
  await withTenant(owner, REPORT_BANK, async (tx) => {
    await tx`insert into tenants (id, slug, name_ar, name_en, seat_limit)
             values (${REPORT_BANK}, 'bank-r', 'بنك التقارير', 'Reports Bank', 100)`;
    const ids: string[] = [];
    for (const name of BRANCHES) {
      const [b] = await tx`insert into branches (tenant_id, name) values (${REPORT_BANK}, ${name})
                           returning id`;
      ids.push(String(b?.id));
    }
    await tx`insert into users (tenant_id, email, full_name, role)
             values (${REPORT_BANK}, ${REPORT_ADMIN}, 'مسؤولة التدريب', 'bank_admin')`;
    for (const [email, branches] of [
      [REPORT_MANAGER, ids.slice(0, 2)],
      [REPORT_MANAGER_EN, ids.slice(0, 2)],
      [REPORT_MANAGER_KB, ids.slice(0, 2)],
      [REPORT_EMPTY_MANAGER, ids.slice(3)],
    ] as const) {
      const [m] = await tx`insert into users (tenant_id, email, full_name, role)
                           values (${REPORT_BANK}, ${email}, 'مدير الفرع', 'manager') returning id`;
      for (const b of branches) {
        await tx`insert into branch_managers (user_id, branch_id, tenant_id)
                 values (${m?.id}, ${b}, ${REPORT_BANK})`;
      }
    }
    for (let i = 0; i < 14; i++) {
      const [u] = await tx`
        insert into users (tenant_id, email, full_name, role, branch_id, employee_no)
        values (${REPORT_BANK}, ${`t${i}@bank-r.sa`}, ${`${NAMES[i % 7]} ${i + 1}`}, 'trainee',
                ${ids[i % 3] as string}, ${`R-${100 + i}`}) returning id`;
      const user = String(u?.id);
      const done = (i * 3) % 11;
      for (const unit of units.slice(0, done)) {
        const [q] = await tx`
          insert into quiz_attempts (tenant_id, user_id, unit_id, unit_version, answers, correct,
                                     total, idem_key)
          values (${REPORT_BANK}, ${user}, ${unit}, 1, '[{"q":1}]', ${2 + (i % 2)}, 3, ${randomUUID()})
          returning id`;
        await tx`insert into unit_completions (tenant_id, user_id, unit_id, attempt_id)
                 values (${REPORT_BANK}, ${user}, ${unit}, ${q?.id})`;
      }
      await tx`
        insert into scenario_attempts (tenant_id, user_id, scenario_id, scenario_version, picks,
                                       points, max_points, score, idem_key)
        values (${REPORT_BANK}, ${user}, ${scenario?.id}, 1, '[{"s":1}]', ${i % 9}, 8,
                ${Math.min(100, ((i % 9) * 100) / 8)}, ${randomUUID()})`;
      if (i % 4 !== 3) {
        await tx`insert into placement_attempts (tenant_id, user_id, answers, score, level, idem_key)
                 values (${REPORT_BANK}, ${user}, '[{"p":1}]', 50, ${LEVELS[i % 4] as string}, ${randomUUID()})`;
      }
    }
  });
}
