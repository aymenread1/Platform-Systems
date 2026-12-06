// T-15 / T-16 (FR-07 UI): a bank admin downloads the template, uploads a CSV with errors, sees
// the preview (counts, refused rows with row number and reason, the new branch), confirms, and
// finds the imported users in «المستخدمون». A file with a wrong header is refused with words.
// axe-clean (no serious/critical) and screenshots at 360 and 1280px at each step.
import { expect, type Page, test } from '@playwright/test';
import { IMPORT_ADMIN } from './global-setup.ts';
import { expectAccessible, shoot, signIn } from './support.ts';

const ackButton = 'أقرّ بأنني اطّلعت على إشعار الخصوصية';

async function accessible(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 0));
  await expectAccessible(page);
}

const tab = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'أقسام المنصة' }).getByRole('link', { name });

const CSV = [
  '﻿full_name,email,role,branch,employee_no',
  'نورة السالم,noura@e2e-import.sa,trainee,الفرع,501',
  '"العتيبي, فهد",fahad@e2e-import.sa,trainee,فرع الملز,502',
  'ريم القحطاني,reem@e2e-import.sa,manager,,',
  'خطأ في البريد,not-an-email,trainee,الفرع,',
  'مسؤول منصة,root2@e2e-import.sa,platform_admin,,',
].join('\r\n');

const file = (name: string, text: string) => ({
  name,
  mimeType: 'text/csv',
  buffer: Buffer.from(text, 'utf8'),
});

test('FR-07: upload a CSV with errors, preview, confirm, users appear', async ({ page }) => {
  await page.goto('/');
  await signIn(page, IMPORT_ADMIN);
  await page.getByRole('button', { name: ackButton }).click();
  await tab(page, 'الاستيراد').click();
  await expect(page.getByRole('heading', { name: 'الاستيراد', level: 2 })).toBeVisible();
  await accessible(page);
  await shoot(page, 'import-upload');

  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'تنزيل القالب (CSV)' }).click();
  expect((await download).suggestedFilename()).toBe('users-template.csv');

  // A wrong header refuses the whole file, in words.
  const picker = page.getByLabel('ملف المستخدمين (CSV أو XLSX)');
  await picker.setInputFiles(file('bad.csv', 'name,mail\nx,y\n'));
  await page.getByRole('button', { name: 'رفع ومعاينة' }).click();
  await expect(page.getByRole('alert')).toContainText('عناوين الأعمدة غير صحيحة');
  await accessible(page);
  await shoot(page, 'import-refused');

  await picker.setInputFiles(file('users.csv', CSV));
  await page.getByRole('button', { name: 'رفع ومعاينة' }).click();
  await expect(page.getByRole('heading', { name: 'معاينة الاستيراد' })).toBeFocused();
  await expect(page.getByText('3 صالحًا')).toBeVisible();
  await expect(page.getByText('2 بأخطاء')).toBeVisible();
  await expect(page.getByText('فروع جديدة ستُنشأ (1): فرع الملز')).toBeVisible();
  const table = page.getByRole('table', { name: /الصفوف المرفوضة/ });
  await expect(table.getByRole('row')).toHaveCount(3);
  await expect(table.getByRole('row').nth(1)).toContainText('5');
  await expect(table.getByRole('row').nth(1)).toContainText('البريد الإلكتروني غير صحيح');
  await expect(table.getByRole('row').nth(2)).toContainText('لا يمكن منح دور مسؤول المنصة');
  await accessible(page);
  await shoot(page, 'import-preview');

  await page.getByRole('button', { name: 'تأكيد استيراد 3 مستخدمًا' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'أُنشئ 3 مستخدمًا و1 فرعًا جديدًا.' }),
  ).toBeVisible();
  await accessible(page);
  await shoot(page, 'import-done');

  await page.getByRole('link', { name: 'عرض المستخدمين' }).click();
  const users = page.getByRole('list', { name: 'المستخدمون' });
  await expect(users).toContainText('نورة السالم');
  await expect(users).toContainText('العتيبي, فهد');
  await expect(users).toContainText('ريم القحطاني');
});
