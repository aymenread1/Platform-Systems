// T-08 / FR-08 (UI): a trainee takes the placement test in the browser and sees a level graded
// by the server; axe-clean and screenshot at 360 and 1280px on every step; the listening button
// is hidden where speechSynthesis is missing.
import { expect, type Page, test } from '@playwright/test';
import { PLACEMENT_USERS } from './global-setup.ts';
import { expectAccessible, shoot, signIn } from './support.ts';

const ackButton = 'أقرّ بأنني اطّلعت على إشعار الخصوصية';

async function openPlacement(page: Page, email: string): Promise<void> {
  await page.goto('/');
  await signIn(page, email);
  await page.getByRole('button', { name: ackButton }).click();
  const nav = page.getByRole('navigation', { name: 'أقسام المنصة' });
  await nav.getByRole('link', { name: 'تحديد المستوى' }).click();
  await expect(page).toHaveURL(/#\/placement$/);
}

test('FR-08: trainee completes the placement test and sees a level; axe-clean at 360/1280px', async ({
  page,
}) => {
  await openPlacement(page, PLACEMENT_USERS[0]);
  await expect(page.getByRole('button', { name: 'ابدأ الاختبار' })).toBeVisible();
  await expect(page.getByText('قريبًا', { exact: true })).toHaveCount(0);
  await expectAccessible(page);
  await shoot(page, 'placement-start');

  await page.getByRole('button', { name: 'ابدأ الاختبار' }).click();
  await expect(page.getByRole('heading', { name: 'سؤال 1 من 12' })).toBeFocused();
  await expectAccessible(page);
  await shoot(page, 'placement-question');

  const hasSpeech = await page.evaluate(() => 'speechSynthesis' in window);
  for (let i = 1; i <= 12; i++) {
    // Focus moves to each new question's heading (after render), then the keyboard answers.
    await expect(page.getByRole('heading', { name: `سؤال ${i} من 12` })).toBeFocused();
    const listen = page.getByRole('button', { name: 'استمع للمقطع' });
    if (i === 7 && hasSpeech) {
      await expect(listen).toBeVisible();
      await expectAccessible(page);
      await shoot(page, 'placement-listening');
    }
    if (i !== 7) await expect(listen).toHaveCount(0);
    // Keyboard: the first option is reachable and answers with Enter.
    const option = page.locator('.opt').first();
    await option.focus();
    await page.keyboard.press('Enter');
  }

  await expect(page.getByRole('heading', { name: 'مراجعة قبل الإرسال' })).toBeFocused();
  await expect(page.getByText('أجبت عن 12 من 12 سؤالًا', { exact: false })).toBeVisible();
  await expectAccessible(page);
  await shoot(page, 'placement-review');
  // Going back keeps the answer chosen (aria-pressed) and returns to the review.
  await page.getByRole('button', { name: 'السؤال السابق' }).click();
  await expect(page.locator('.opt').first()).toHaveAttribute('aria-pressed', 'true');
  await page.locator('.opt').first().click();

  await page.getByRole('button', { name: 'إرسال الإجابات' }).click();
  const result = page.getByRole('heading', { name: /^نتيجتك: (A2|B1|B2|C1) \(\d{1,3}%\)$/ });
  await expect(result).toBeFocused();
  await expect(page.getByText('هذه نتيجتك الرسمية قبل البرنامج.')).toBeVisible();
  await expectAccessible(page);
  await shoot(page, 'placement-result');

  // Back on the tab later: the official result and when a retake is allowed (A-02).
  await page.reload();
  await expect(page.getByText(/النتيجة الرسمية \(قبل البرنامج\)/)).toBeVisible();
  await expect(page.getByText(/المحاولة التالية متاحة في/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'إعادة الاختبار' })).toHaveCount(0);
  await expectAccessible(page);
  await shoot(page, 'placement-status');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expectAccessible(page);
  await shoot(page, 'placement-status-dark');
});

test('FR-08: without speechSynthesis the listening button is not shown', async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'speechSynthesis');
    Reflect.deleteProperty(window, 'SpeechSynthesisUtterance');
  });
  await openPlacement(page, PLACEMENT_USERS[1]);
  await page.getByRole('button', { name: 'ابدأ الاختبار' }).click();
  for (let i = 1; i < 7; i++) {
    await expect(page.getByRole('heading', { name: `سؤال ${i} من 12` })).toBeFocused();
    await page.locator('.opt').first().click();
  }
  await expect(page.getByRole('heading', { name: 'سؤال 7 من 12' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'استمع للمقطع' })).toHaveCount(0);
});
