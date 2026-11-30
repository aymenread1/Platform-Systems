// T-19 / T-20 (FR-18, FR-19, FR-20 UI): a trainee with 7 completed units takes the final in the
// browser (answers from the owner-read key), passes and sees the certificate; the public verify
// page says «صالحة»; the bank admin revokes it from «المستخدمون», and the page then says
// «ملغاة». axe-clean, screenshots at 360 / 1280px at each step.
import { readFile } from 'node:fs/promises';
import { expect, type Page, test } from '@playwright/test';
import { answerKey } from '../integration/final-helpers.ts';
import { openDbs } from '../integration/helpers.ts';
import { FINAL_ADMIN, FINAL_USER } from './global-setup.ts';
import { expectAccessible, shoot, signIn } from './support.ts';

const ackButton = 'أقرّ بأنني اطّلعت على إشعار الخصوصية';
test.describe.configure({ mode: 'serial' });

let verifyUrl = '';

async function enter(page: Page, email: string): Promise<void> {
  await page.goto('/');
  await signIn(page, email);
  const ack = page.getByRole('button', { name: ackButton });
  await expect(ack.or(page.getByRole('navigation', { name: 'أقسام المنصة' }))).toBeVisible();
  if (await ack.isVisible()) await ack.click();
}

/** axe from the top: the sticky tab bar over scrolled content reads as target-size (units.spec). */
async function accessible(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 0));
  await expectAccessible(page);
}

const tab = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'أقسام المنصة' }).getByRole('link', { name });

/** Question text → the correct option's text, read as the owner (the app never sends it). */
async function correctByText(): Promise<Map<string, string>> {
  const dbs = openDbs();
  try {
    const key = await answerKey(dbs);
    const rows = await dbs.owner`select id, body from content_published where kind = 'final_q'`;
    return new Map(
      rows.map((r) => {
        const b = r.body as { text: string; options: string[] };
        return [b.text, b.options[key.get(String(r.id))?.correct ?? 0] as string];
      }),
    );
  } finally {
    await dbs.db.end();
    await dbs.owner.end();
  }
}

test('FR-18/FR-19: a trainee with 7 units passes the final and sees the certificate', async ({
  page,
}) => {
  const right = await correctByText();
  await enter(page, FINAL_USER);
  await tab(page, 'الاختبار الختامي').click();
  await expect(page.getByText('7 من 7')).toBeVisible();
  await accessible(page);
  await shoot(page, 'final-start');

  await page.getByRole('button', { name: 'ابدأ التقييم الختامي' }).click();
  await expect(page.getByRole('heading', { name: 'سؤال 1 من 20' })).toBeFocused();
  await expect(page.getByText(/الوقت المتبقي: (40:00|39:5\d)/)).toBeVisible();
  await accessible(page);
  await shoot(page, 'final-question');
  for (let i = 1; i <= 20; i++) {
    await expect(page.getByRole('heading', { name: `سؤال ${i} من 20` })).toBeVisible();
    const text = (await page.locator('legend.pl-question').textContent()) ?? '';
    const answer = right.get(text.trim());
    expect(answer, text).toBeTruthy();
    await page
      .locator('.opt', { hasText: answer as string })
      .first()
      .click();
    if (i < 20) await page.getByRole('button', { name: 'التالي' }).click();
  }
  await expect(page.getByText('أجبت عن 20 من 20')).toBeVisible();
  await page.getByRole('button', { name: 'إرسال التقييم' }).click();

  await expect(page.getByRole('heading', { name: 'نتيجتك: C1 (100%)' })).toBeFocused();
  const cert = page.getByRole('region', { name: 'شهادة إتمام البرنامج' });
  await expect(cert).toContainText(/IC-BE-\d{4}-\d{6}/);
  await expect(cert).toContainText('سارة الأحمد');
  verifyUrl = (await cert.getByRole('link').getAttribute('href')) ?? '';
  expect(verifyUrl).toMatch(/\/verify\/[A-Za-z0-9_-]{43}$/);
  await accessible(page);
  await shoot(page, 'final-certificate');

  // T-21: the certificate as a PDF.
  const download = page.waitForEvent('download');
  await cert.getByRole('button', { name: 'تنزيل الشهادة (PDF)' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^certificate-IC-BE-\d{4}-\d{6}\.pdf$/);
  const bytes = await readFile(await file.path());
  expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
  await expect(cert.getByRole('button', { name: 'تنزيل الشهادة (PDF)' })).toBeEnabled();
  await accessible(page);
});

test('FR-20: the public verify page shows a valid certificate, nothing private', async ({
  page,
}) => {
  await page.goto(verifyUrl);
  await expect(page.getByRole('heading', { name: 'التحقق من الشهادة' })).toBeVisible();
  await expect(page.getByRole('status')).toHaveText('الشهادة صالحة');
  await expect(page.locator('main')).toContainText('سارة الأحمد');
  await expect(page.locator('main')).not.toContainText('@');
  await expect(page.locator('main')).not.toContainText('%');
  await accessible(page);
  await shoot(page, 'verify-valid');
});

test('FR-19/FR-20: the bank admin revokes it from «المستخدمون»; the page then says revoked', async ({
  page,
}) => {
  await enter(page, FINAL_ADMIN);
  await tab(page, 'المستخدمون').click();
  await page.getByLabel('بحث بالاسم أو البريد أو الرقم الوظيفي').fill(FINAL_USER);
  await page.getByRole('button', { name: 'التقييم الختامي والشهادة: سارة الأحمد' }).click();
  await expect(page.getByText('استُخدمت 1 من 3 محاولات')).toBeVisible();
  await accessible(page);
  await shoot(page, 'users-final-panel');
  await page.getByRole('button', { name: 'إلغاء الشهادة' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'اكتب سبب الإلغاء' })).toBeVisible();
  await page.getByLabel('سبب الإلغاء').fill('صدرت بالخطأ');
  await page.getByRole('button', { name: 'إلغاء الشهادة' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'أُلغيت شهادة سارة الأحمد' }),
  ).toBeVisible();
  await expect(page.getByText('ملغاة')).toBeVisible();
  await accessible(page);

  await page.goto(verifyUrl);
  await expect(page.getByRole('status')).toHaveText('الشهادة ملغاة');
  await accessible(page);
  await shoot(page, 'verify-revoked');
});
