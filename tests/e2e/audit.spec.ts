// FIX-11 (FR-22 UI): the platform admin's «سجل التدقيق» tab lists GET /platform/audit — a table of
// events (time, bank, actor, action, resource, IP), the bank and action filters and the page size
// the API takes, keyset paging (older / newer), and loading, empty and error states. Arabic (RTL)
// and English (LTR); axe-clean, no page overflow and 44px targets at 360 and 1280px.
// The rows paged here are seeded for bank B with an action no other spec writes (tenant.update on
// bank B), so the counts hold whatever the other specs log in parallel.
import { expect, type Page, test } from '@playwright/test';
import { openDbs, unrestricted } from '../integration/helpers.ts';
import { AUDIT_ADMIN } from './global-setup.ts';
import { expectAccessible, shoot, signIn } from './support.ts';

const SEEDED = 60;
/** Bank B's id, read by slug: helpers.ts draws the ids at import, once per process. */
let BANK_B = '';

test.beforeAll(async () => {
  const dbs = openDbs();
  try {
    await unrestricted(dbs, ['audit_log', 'tenants'], async (tx) => {
      const [b] = await tx`select id from tenants where slug = 'bank-b'`;
      BANK_B = String(b?.id);
      for (let i = 1; i <= SEEDED; i++) {
        await tx`insert into audit_log (tenant_id, action, target, ip)
                 values (${BANK_B}, 'tenant.update', ${`tenant:${BANK_B}`}, ${`192.0.2.${i}`})`;
      }
    });
  } finally {
    await dbs.db.end();
    await dbs.owner.end();
  }
});

const AR = {
  ack: 'أقرّ بأنني اطّلعت على إشعار الخصوصية',
  nav: 'أقسام المنصة',
  tab: 'سجل التدقيق',
  table: 'أحداث سجل التدقيق',
  cols: ['الوقت', 'البنك', 'الفاعل', 'الإجراء', 'المورد', 'IP'],
  bank: 'البنك',
  action: 'الإجراء',
  size: 'عدد الصفوف',
  older: 'الأقدم',
  newer: 'الأحدث',
  empty: 'لا أحداث تطابق التصفية.',
};

async function openAudit(page: Page): Promise<void> {
  await page.goto('/');
  await signIn(page, AUDIT_ADMIN);
  // The privacy notice comes at the first sign-in only (tests of this file run in order).
  const ack = page.getByRole('button', { name: AR.ack });
  const nav = page.getByRole('navigation', { name: AR.nav });
  await expect(ack.or(nav)).toBeVisible();
  if (await ack.isVisible()) await ack.click();
  await nav.getByRole('link', { name: AR.tab }).click();
  await expect(page.getByRole('heading', { name: AR.tab, level: 2 })).toBeVisible();
}

const rows = (page: Page, name = AR.table) => page.getByRole('table', { name }).locator('tbody tr');

/** axe at 360px (events as cards) and at 1280px (the table), from the top of the page. */
async function atTopAccessible(page: Page): Promise<void> {
  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await expectAccessible(page);
  }
}

test('FR-22: the audit tab lists events with filters and keyset paging (Arabic, RTL)', async ({
  page,
}) => {
  await openAudit(page);
  const table = page.getByRole('table', { name: AR.table });
  await expect(table).toBeVisible();
  for (const col of AR.cols) {
    await expect(table.getByRole('columnheader', { name: col, exact: true })).toBeVisible();
  }
  // The admin's own sign-in is already logged.
  await expect(table).toContainText('auth.login.success');
  await atTopAccessible(page);
  await shoot(page, 'audit-list');

  // Filter: bank B and the seeded action → 50 (default page), then the 10 older, then back.
  await page.getByLabel(AR.bank, { exact: true }).selectOption({ label: 'بنك · bank-b' });
  await page.getByLabel(AR.action, { exact: true }).selectOption('tenant.update');
  await expect(rows(page)).toHaveCount(50);
  await expect(rows(page).first()).toContainText('192.0.2.60');
  await expect(rows(page).first()).toContainText(`tenant:${BANK_B}`);
  await expect(rows(page).first()).toContainText('بنك · bank-b');
  const newer = page.getByRole('button', { name: AR.newer });
  const older = page.getByRole('button', { name: AR.older });
  await expect(newer).toHaveAttribute('aria-disabled', 'true');
  await older.click();
  await expect(rows(page)).toHaveCount(SEEDED - 50);
  await expect(rows(page).first()).toContainText('192.0.2.10');
  await expect(older).toHaveAttribute('aria-disabled', 'true');
  await atTopAccessible(page);
  await shoot(page, 'audit-older');
  await newer.click();
  await expect(rows(page)).toHaveCount(50);

  // Page size 25: two pages of 25 before the last 10.
  await page.getByLabel(AR.size).selectOption('25');
  await expect(rows(page)).toHaveCount(25);
  await older.click();
  await expect(rows(page).first()).toContainText('192.0.2.35');

  // Empty state.
  await page.getByLabel(AR.action, { exact: true }).selectOption('ops.purge.bank');
  await expect(page.getByText(AR.empty)).toBeVisible();
  await expect(page.getByRole('table', { name: AR.table })).toHaveCount(0);
  await atTopAccessible(page);
  await shoot(page, 'audit-empty');
});

test('FR-22: the audit tab shows loading, then a server error as an alert, and recovers', async ({
  page,
}) => {
  await openAudit(page);
  await expect(page.getByRole('table', { name: AR.table })).toBeVisible();
  let release: () => void = () => undefined;
  const held = new Promise<void>((r) => {
    release = r;
  });
  await page.route('**/api/v1/platform/audit?*', async (route) => {
    await held;
    await route.fulfill({
      status: 500,
      contentType: 'application/problem+json',
      body: '{"type":"about:blank","title":"Internal Server Error","status":500}',
    });
  });
  await page.getByLabel(AR.action, { exact: true }).selectOption('user.create');
  await expect(page.getByRole('status').filter({ hasText: 'جارٍ التحميل' })).toBeVisible();
  release();
  await expect(page.getByRole('alert')).toBeVisible();
  await atTopAccessible(page);
  await shoot(page, 'audit-error');
  await page.unroute('**/api/v1/platform/audit?*');
  await page.getByLabel(AR.action, { exact: true }).selectOption('');
  await expect(page.getByRole('table', { name: AR.table })).toBeVisible();
});

test('FR-22/FR-25: the audit tab in English (LTR) is axe-clean at 360 and 1280px', async ({
  page,
}) => {
  await openAudit(page);
  await page.getByRole('button', { name: 'English', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  await expect(page.getByRole('heading', { name: 'Audit log', level: 2 })).toBeVisible();
  const table = page.getByRole('table', { name: 'Audit log events' });
  for (const col of ['Time', 'Bank', 'Actor', 'Action', 'Resource', 'IP']) {
    await expect(table.getByRole('columnheader', { name: col, exact: true })).toBeVisible();
  }
  await page.getByLabel('Bank', { exact: true }).selectOption({ label: 'Bank · bank-b' });
  await page.getByLabel('Action', { exact: true }).selectOption('tenant.update');
  await expect(rows(page, 'Audit log events')).toHaveCount(50);
  await expect(page.getByRole('button', { name: 'Older' })).toBeVisible();
  await atTopAccessible(page);
  await shoot(page, 'en-audit-list');
  await page.getByRole('button', { name: 'العربية', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
});
