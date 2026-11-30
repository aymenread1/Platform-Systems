// T-24 (FR-23 UI): a bank admin downloads a trainee's data export (a JSON file with their
// profile and learning data), then erases the trainee through the confirmation dialog: the
// button refuses until the email is typed, the dialog says it is irreversible and that the
// certificate stays, and afterwards the trainee is gone from the list. axe-clean (no serious or
// critical findings) with screenshots at 360 and 1280px of the card and the dialog.
import { readFile } from 'node:fs/promises';
import { expect, type Page, test } from '@playwright/test';
import { PDPL_ADMIN, PDPL_USER } from './global-setup.ts';
import { expectAccessible, shoot, signIn } from './support.ts';

const ackButton = 'أقرّ بأنني اطّلعت على إشعار الخصوصية';
const NAME = 'ريم للحذف';

async function enter(page: Page, email: string): Promise<void> {
  await page.goto('/');
  await signIn(page, email);
  const ack = page.getByRole('button', { name: ackButton });
  await expect(ack.or(page.getByRole('navigation', { name: 'أقسام المنصة' }))).toBeVisible();
  if (await ack.isVisible()) await ack.click();
}

async function accessible(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 0));
  await expectAccessible(page);
}

test('FR-23: bank admin exports a trainee’s data, then erases the trainee', async ({ page }) => {
  await enter(page, PDPL_ADMIN);
  await page
    .getByRole('navigation', { name: 'أقسام المنصة' })
    .getByRole('link', { name: 'المستخدمون' })
    .click();
  await page.getByLabel('بحث بالاسم أو البريد أو الرقم الوظيفي').fill(PDPL_USER);
  const list = page.getByRole('list', { name: 'المستخدمون' });
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await accessible(page);
  await shoot(page, 'users-privacy-actions');

  // Access request: the file is the trainee's own data.
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: `تصدير بيانات ${NAME}` }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^data-export-[0-9a-f-]{36}\.json$/);
  const doc = JSON.parse(await readFile(await download.path(), 'utf8'));
  expect(doc.subject).toMatchObject({ email: PDPL_USER, fullName: NAME, employeeNo: 'PD-7' });
  expect(doc.unitCompletions).toHaveLength(2);

  // Erasure request: a modal that explains, and refuses until the email is typed.
  await page.getByRole('button', { name: `حذف بيانات ${NAME} وإخفاء هويته` }).click();
  const dialog = page.getByRole('dialog', { name: `حذف بيانات ${NAME} وإخفاء هويته` });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('نهائي ولا يمكن التراجع عنه');
  await expect(dialog).toContainText('تبقى الشهادة الصادرة');
  // the button stays disabled (aria-disabled) and Enter in the field explains why
  await expect(dialog.getByRole('button', { name: 'حذف نهائي' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  const field = dialog.getByLabel(/للتأكيد اكتب البريد الإلكتروني/);
  await field.fill('pdpl@bank-a');
  await field.press('Enter');
  await expect(dialog.getByRole('alert')).toContainText('اكتب البريد الإلكتروني');
  await accessible(page);
  await shoot(page, 'users-erase-dialog');

  // Esc closes it without erasing anything.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(list.getByRole('listitem')).toHaveCount(1);

  await page.getByRole('button', { name: `حذف بيانات ${NAME} وإخفاء هويته` }).click();
  await dialog.getByLabel(/للتأكيد اكتب البريد الإلكتروني/).fill(PDPL_USER.toUpperCase());
  await dialog.getByRole('button', { name: 'حذف نهائي' }).click();
  await expect(page.getByRole('status').filter({ hasText: `حُذفت بيانات ${NAME}` })).toBeVisible();
  await expect(page.getByText('لا يوجد مستخدمون يطابقون البحث.')).toBeVisible();
  await accessible(page);
  await shoot(page, 'users-erased');
});
