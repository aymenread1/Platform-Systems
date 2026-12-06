// T-10 / FR-10 (UI): a trainee flips a card with the keyboard, rates «أعرفها» and «لا أعرفها», and
// the boxes per box update; a second device (another browser context, another sign-in) shows the
// same boxes. axe-clean and screenshots at 360 and 1280px; the listening button is hidden where
// speechSynthesis is missing.
import { type Browser, expect, type Page, test } from '@playwright/test';
import { VOCAB_USERS } from './global-setup.ts';
import { expectAccessible, shoot, signIn } from './support.ts';

const ackButton = 'أقرّ بأنني اطّلعت على إشعار الخصوصية';

async function openVocab(page: Page, email: string, ack: boolean): Promise<void> {
  await page.goto('/');
  await signIn(page, email);
  if (ack) await page.getByRole('button', { name: ackButton }).click();
  const nav = page.getByRole('navigation', { name: 'أقسام المنصة' });
  await nav.getByRole('link', { name: 'المفردات' }).click();
  await expect(page).toHaveURL(/#\/vocab$/);
}

async function accessibleAtTop(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 0));
  await expectAccessible(page);
}

const boxes = (page: Page) => page.getByRole('list', { name: 'تقدّمك حسب الصندوق' });

async function secondDevice(browser: Browser, email: string): Promise<Page> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await openVocab(page, email, false);
  return page;
}

test('FR-10: flip, rate known and unknown, boxes update and sync to a second device; axe 360/1280', async ({
  page,
  browser,
}) => {
  await openVocab(page, VOCAB_USERS[0], true);
  await expect(page.getByText('بطاقة 1 من 30')).toBeVisible();
  await expect(page.getByText('تتقن 0 مصطلحًا')).toBeVisible();
  const card = page.locator('button.flash');
  await expect(card).toHaveAccessibleName(/^account holder\s*اضغط لرؤية المعنى$/);
  await expect(boxes(page).locator('li').first()).toContainText('30');
  await accessibleAtTop(page);
  await shoot(page, 'vocab-front');

  // Keyboard: focus the card and press Enter to flip it.
  await card.focus();
  await page.keyboard.press('Enter');
  await expect(card).toHaveAttribute('aria-pressed', 'true');
  await expect(card).toHaveAccessibleName(
    /^account holder\s*صاحب الحساب\s*The person who owns the account\.$/,
  );
  await page.waitForTimeout(600);
  await accessibleAtTop(page);
  await shoot(page, 'vocab-back');

  await page.getByRole('button', { name: 'أعرفها', exact: true }).click();
  await expect(page.getByText('بطاقة 2 من 30')).toBeVisible();
  await expect(card).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'لا أعرفها' }).click();
  await expect(page.getByText('بطاقة 3 من 30')).toBeVisible();
  const items = boxes(page).locator('li');
  await expect(items.nth(0)).toContainText('29');
  await expect(items.nth(1)).toContainText('1');
  await accessibleAtTop(page);
  await shoot(page, 'vocab-rated');

  // Another device of the same trainee sees the same boxes (kept on the server).
  const other = await secondDevice(browser, VOCAB_USERS[0]);
  const otherItems = boxes(other).locator('li');
  await expect(otherItems.nth(0)).toContainText('29');
  await expect(otherItems.nth(1)).toContainText('1');
  await expect(other.getByText('بطاقة 3 من 30')).toBeVisible();
  await other.context().close();

  await page.emulateMedia({ colorScheme: 'dark' });
  await accessibleAtTop(page);
  await shoot(page, 'vocab-rated-dark');
});

test('FR-10/FR-13: the listening button is hidden without speechSynthesis', async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'speechSynthesis');
    Reflect.deleteProperty(window, 'SpeechSynthesisUtterance');
  });
  await openVocab(page, VOCAB_USERS[1], true);
  await expect(page.getByText('بطاقة 1 من 30')).toBeVisible();
  await expect(page.getByRole('button', { name: /^استمع:/ })).toHaveCount(0);
});
