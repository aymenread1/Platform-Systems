// T-17 / T-18 (FR-15, FR-16 UI): the manager's «لوحة الفرع» shows only their two branches
// (KPIs, level table with bars, laggards) and narrows to one; a manager of an empty branch sees
// the empty state; «التقارير» adds the trainee table (sort, search, paging); the bank admin
// filters by branch and period (a reversed period is refused in the browser). axe-clean, and
// screenshots at 360 and 1280px with no page overflow and 44px targets.
import { readFile } from 'node:fs/promises';
import { expect, type Page, test } from '@playwright/test';
import { REPORT_ADMIN, REPORT_EMPTY_MANAGER, REPORT_MANAGER } from './reports-seed.ts';
import { expectAccessible, shoot, signIn } from './support.ts';

const ackButton = 'أقرّ بأنني اطّلعت على إشعار الخصوصية';

async function enter(page: Page, email: string): Promise<void> {
  await page.goto('/');
  await signIn(page, email);
  // The privacy notice appears only at a user's first sign-in (specs here share users).
  const ack = page.getByRole('button', { name: ackButton });
  await expect(ack.or(page.getByRole('navigation', { name: 'أقسام المنصة' }))).toBeVisible();
  if (await ack.isVisible()) await ack.click();
}

async function accessible(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 0));
  await expectAccessible(page);
}

const tab = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'أقسام المنصة' }).getByRole('link', { name });
const kpi = (page: Page, label: string) =>
  page.locator('.kpi').filter({ hasText: label }).locator('.n');

test('FR-15: the manager dashboard shows their two branches only, then one', async ({ page }) => {
  await enter(page, REPORT_MANAGER);
  await expect(page.getByRole('heading', { name: 'لوحة الفرع', level: 2 })).toBeVisible();
  await expect(kpi(page, 'عدد المتدربين')).toHaveText('10');
  const branch = page.getByLabel('الفرع');
  await expect(branch.locator('option')).toHaveText(['كل الفروع', 'فرع العليا', 'فرع الملز']);
  await expect(page.getByRole('table', { name: /عدد المتدربين في كل مستوى/ })).toBeVisible();
  await expect(
    page.getByRole('list', { name: 'المتأخرون' }).getByRole('listitem').first(),
  ).toBeVisible();
  await accessible(page);
  await shoot(page, 'branch-board');

  await branch.selectOption({ label: 'فرع الملز' });
  await expect(kpi(page, 'عدد المتدربين')).toHaveText('5');
  await accessible(page);
});

test('FR-15: a manager of a branch without trainees sees the empty state', async ({ page }) => {
  await enter(page, REPORT_EMPTY_MANAGER);
  await expect(page.getByRole('status').filter({ hasText: 'لا يوجد متدربون نشطون' })).toBeVisible();
  await expect(page.locator('.kpi')).toHaveCount(0);
  await accessible(page);
  await shoot(page, 'branch-board-empty');
});

test("FR-16: the manager's reports — sortable, searchable table of their trainees", async ({
  page,
}) => {
  await enter(page, REPORT_MANAGER);
  await tab(page, 'التقارير').click();
  const table = page.locator('table.trainees');
  await expect(table.locator('tbody tr')).toHaveCount(10);
  const completion = page.getByRole('columnheader', { name: 'الإكمال' });
  await completion.getByRole('button').click();
  await expect(completion).toHaveAttribute('aria-sort', 'ascending');
  await completion.getByRole('button').click();
  await expect(completion).toHaveAttribute('aria-sort', 'descending');
  await page.getByLabel('بحث بالاسم أو البريد أو الرقم الوظيفي').fill('R-104');
  await expect(table.locator('tbody tr')).toHaveCount(1);
  await expect(table).toContainText('ريم 5');
  await accessible(page);
  await shoot(page, 'reports-manager');
});

test('FR-16: the bank admin filters by branch and period and pages the table', async ({ page }) => {
  await enter(page, REPORT_ADMIN);
  await tab(page, 'التقارير').click();
  await expect(kpi(page, 'عدد المتدربين')).toHaveText('14');
  await expect(page.getByLabel('الفرع').locator('option')).toHaveCount(5);
  await page.getByLabel('صفوف في الصفحة').selectOption('10');
  await expect(page.locator('table.trainees tbody tr')).toHaveCount(10);
  await page.getByRole('button', { name: 'التالي' }).click();
  await expect(page.locator('table.trainees tbody tr')).toHaveCount(4);
  await expect(page.getByRole('status').filter({ hasText: 'صفحة 2 من 2' })).toBeVisible();
  await accessible(page);
  await shoot(page, 'reports-admin');

  // A reversed period is refused before any request; a valid one applies.
  await page.getByLabel('من تاريخ').fill('2026-12-31');
  await page.getByLabel('إلى تاريخ').fill('2026-01-01');
  await expect(page.getByRole('alert').filter({ hasText: 'يجب أن تسبق البداية' })).toBeVisible();
  await expect(page.getByLabel('من تاريخ')).toHaveAttribute('aria-invalid', 'true');
  await accessible(page);
  await shoot(page, 'reports-period-error');
  await page.getByLabel('من تاريخ').fill('2026-01-01');
  await page.getByLabel('إلى تاريخ').fill('2026-12-31');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.getByLabel('الفرع').selectOption({ label: 'فرع جدة' });
  await expect(kpi(page, 'عدد المتدربين')).toHaveText('4');
});

/** Clicks an export button and returns the file's name and first bytes. */
async function exported(page: Page, name: string) {
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name }).click();
  const file = await download;
  return {
    name: file.suggestedFilename(),
    head: (await readFile(await file.path())).subarray(0, 5),
  };
}

test('FR-17: the manager exports the table on screen as Excel and as PDF', async ({ page }) => {
  await enter(page, REPORT_MANAGER);
  await tab(page, 'التقارير').click();
  await expect(page.locator('table.trainees tbody tr')).toHaveCount(10);
  await page.getByLabel('بحث بالاسم أو البريد أو الرقم الوظيفي').fill('R-104');
  await expect(page.locator('table.trainees tbody tr')).toHaveCount(1);
  const xlsx = await exported(page, 'تصدير Excel');
  expect(xlsx.name).toMatch(/^trainees-\d{4}-\d{2}-\d{2}\.xlsx$/);
  expect(xlsx.head.subarray(0, 2).toString()).toBe('PK');
  const pdf = await exported(page, 'تصدير PDF');
  expect(pdf.name).toMatch(/^trainees-\d{4}-\d{2}-\d{2}\.pdf$/);
  expect(pdf.head.toString()).toBe('%PDF-');
  await expect(page.getByRole('button', { name: 'تصدير PDF' })).toBeEnabled();
  await accessible(page);
  await shoot(page, 'reports-export');
});
