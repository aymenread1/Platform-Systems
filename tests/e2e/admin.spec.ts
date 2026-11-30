// T-13 / T-14 (FR-04, FR-05, FR-06 UI): the platform admin creates a bank with one seat; its first
// bank_admin signs in with the code mailed to them (Mailpit), adds a branch and a trainee, and the
// second trainee is refused with the seat-limit message. Form errors show in a focused summary.
// axe-clean (no serious/critical) and screenshots at 360 and 1280px at each step.
import { type Browser, expect, type Page, test } from '@playwright/test';
import { expectAccessible, shoot, signIn } from './support.ts';

const ackButton = 'أقرّ بأنني اطّلعت على إشعار الخصوصية';
const BANK_ADMIN = 'admin@e2e-bank.sa';

async function enter(page: Page, email: string): Promise<void> {
  await page.goto('/');
  await signIn(page, email);
  await page.getByRole('button', { name: ackButton }).click();
}

async function accessible(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 0));
  await expectAccessible(page);
}

const tab = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'أقسام المنصة' }).getByRole('link', { name });

async function createBank(page: Page): Promise<void> {
  await enter(page, 'root@platform.sa');
  await expect(page.getByRole('heading', { name: 'البنوك', level: 2 })).toBeVisible();
  await expect(page.getByRole('list', { name: 'البنوك' })).toContainText('bank-a');
  await accessible(page);
  await shoot(page, 'tenants-list');

  // Empty submit: a focused summary names every field.
  await page.getByRole('button', { name: 'إضافة البنك' }).click();
  const summary = page.getByRole('alert').filter({ hasText: 'المعرّف' });
  await expect(summary).toBeFocused();
  await expect(page.getByLabel('حد المقاعد')).toHaveAttribute('aria-invalid', 'true');
  await accessible(page);
  await shoot(page, 'tenants-errors');

  await page.getByLabel('اسم البنك بالعربية').fill('بنك الاختبار الشامل');
  await page.getByLabel('اسم البنك بالإنجليزية').fill('E2E Test Bank');
  await page.getByLabel('المعرّف (slug)').fill('e2e-bank');
  await page.getByLabel('حد المقاعد').fill('1');
  await page.getByLabel('بريد أول مسؤول للبنك').fill(BANK_ADMIN);
  await page.getByRole('button', { name: 'إضافة البنك' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'أُضيف بنك الاختبار الشامل' }),
  ).toBeVisible();
  const card = page.getByRole('listitem').filter({ hasText: 'e2e-bank' });
  await expect(card).toContainText('0 / 1 مقعدًا مستخدمًا');
  await accessible(page);
  await shoot(page, 'tenants-created');
}

async function bankAdmin(browser: Browser): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await enter(page, BANK_ADMIN);
  await expect(page.getByRole('heading', { name: 'الفروع', level: 2 })).toBeVisible();
  await expect(page.getByText('لا توجد فروع نشطة بعد.')).toBeVisible();
  await page.getByLabel('اسم الفرع').fill('فرع العليا');
  await page.getByLabel('رمز الفرع (اختياري)').fill('OLY-01');
  await page.getByRole('button', { name: 'إضافة الفرع' }).click();
  await expect(page.getByRole('list', { name: 'الفروع' })).toContainText('فرع العليا');
  await accessible(page);
  await shoot(page, 'branches');
  // The managers form loads the bank's managers when opened (none yet in a new bank).
  await page.getByRole('button', { name: 'مدراء فرع العليا' }).click();
  await expect(
    page.getByText('لا يوجد مستخدمون بدور مدير فرع بعد.', { exact: false }),
  ).toBeVisible();
  await accessible(page);
  await page.getByRole('button', { name: 'إلغاء' }).click();
  await expect(page.getByRole('button', { name: 'أرشفة فرع العليا' })).toBeVisible();
  return page;
}

async function addTrainee(page: Page, name: string, email: string): Promise<void> {
  await page.locator('#un-fullName').fill(name);
  await page.locator('#un-email').fill(email);
  await page.locator('#un-role').selectOption('trainee');
  await page.locator('#un-branchId').selectOption({ label: 'فرع العليا' });
  await page.getByRole('button', { name: 'إضافة المستخدم' }).click();
}

test('FR-04/05/06: create a bank, its admin adds a branch and a trainee; seat limit refused', async ({
  page,
  browser,
}) => {
  await createBank(page);
  const admin = await bankAdmin(browser);

  await tab(admin, 'المستخدمون').click();
  await expect(admin).toHaveURL(/#\/users$/);
  await expect(admin.getByText('المقاعد: 0 / 1 مقعدًا مستخدمًا')).toBeVisible();
  await addTrainee(admin, 'سارة المتدربة', 'sara@e2e-bank.sa');
  await expect(admin.getByRole('list', { name: 'المستخدمون' })).toContainText('سارة المتدربة');
  await expect(admin.getByText('المقاعد: 1 / 1 مقعدًا مستخدمًا')).toBeVisible();

  await addTrainee(admin, 'خالد المتدرب', 'khaled@e2e-bank.sa');
  const refused = admin.getByRole('alert').filter({ hasText: 'وصل البنك إلى حد المقاعد' });
  await expect(refused).toBeVisible();
  await expect(refused).toBeFocused();
  await accessible(admin);
  await shoot(admin, 'users-seat-limit');

  // The search narrows the list; the trainee's card offers to disable them.
  await admin.getByLabel('بحث بالاسم أو البريد أو الرقم الوظيفي').fill('sara@');
  await expect(admin.getByRole('list', { name: 'المستخدمون' }).getByRole('listitem')).toHaveCount(
    1,
  );
  await expect(admin.getByRole('button', { name: 'تعطيل سارة المتدربة' })).toBeVisible();
  await admin.emulateMedia({ colorScheme: 'dark' });
  await accessible(admin);
  await shoot(admin, 'users-dark');
  await admin.context().close();
});
