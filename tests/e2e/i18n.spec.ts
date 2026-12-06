// T-28 (FR-25): the English interface. The language switch in the top bar turns the texts and
// <html lang dir> to English/LTR, the choice survives a reload (localStorage), and switching back
// restores Arabic/RTL. axe-clean in both languages; English screenshots at 360 and 1280px
// (test-results/screens/en-*) of sign-in, the trainee home and the manager's reports, with no
// page overflow and 44px targets.
import { expect, type Page, test } from '@playwright/test';
import { I18N_USER } from './global-setup.ts';
import { REPORT_MANAGER_EN } from './reports-seed.ts';
import { expectAccessible, shoot, signIn } from './support.ts';

const html = (page: Page) => page.locator('html');
const toEnglish = (page: Page) => page.getByRole('button', { name: 'English', exact: true });
const toArabic = (page: Page) => page.getByRole('button', { name: 'العربية', exact: true });

async function atTopAccessible(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 0));
  await expectAccessible(page);
}

/** Signs in through the English screens; the privacy notice appears only at the first sign-in. */
async function signInEnglish(page: Page, email: string): Promise<void> {
  const ack = page.getByRole('button', {
    name: 'I acknowledge that I have read the privacy notice',
  });
  const nav = page.getByRole('navigation', { name: 'Platform sections' });
  await signIn(page, email, 'en');
  await expect(ack.or(nav)).toBeVisible();
  if (await ack.isVisible()) {
    await atTopAccessible(page);
    await ack.click();
  }
  await expect(nav).toBeVisible();
}

test('FR-25: the language switch turns the UI to English/LTR, persists across reload, and back', async ({
  page,
}) => {
  await page.goto('/');
  await expect(html(page)).toHaveAttribute('lang', 'ar');
  await expect(html(page)).toHaveAttribute('dir', 'rtl');
  await expect(page.getByRole('heading', { name: 'تسجيل الدخول' })).toBeVisible();

  await toEnglish(page).click();
  await expect(html(page)).toHaveAttribute('lang', 'en');
  await expect(html(page)).toHaveAttribute('dir', 'ltr');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await expect(toArabic(page)).toBeFocused();
  await expectAccessible(page);
  await shoot(page, 'en-sign-in');

  await page.reload();
  await expect(html(page)).toHaveAttribute('dir', 'ltr');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

  await signInEnglish(page, I18N_USER);
  await expect(page.getByRole('heading', { name: 'Next step' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Placement', exact: true })).toBeVisible();
  await atTopAccessible(page);
  await shoot(page, 'en-home');

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Home', level: 2 })).toBeVisible();
  await expect(html(page)).toHaveAttribute('lang', 'en');

  await toArabic(page).click();
  await expect(html(page)).toHaveAttribute('lang', 'ar');
  await expect(html(page)).toHaveAttribute('dir', 'rtl');
  await expect(page.getByRole('heading', { name: 'الخطوة التالية' })).toBeVisible();
  await atTopAccessible(page);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'الرئيسية', level: 2 })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('beh.locale'))).toBe('ar');
});

test("FR-25: the manager's reports in English are axe-clean at 360 and 1280px", async ({
  page,
}) => {
  await page.goto('/');
  await toEnglish(page).click();
  await signInEnglish(page, REPORT_MANAGER_EN);
  await expect(page.getByRole('heading', { name: 'Branch board', level: 2 })).toBeVisible();
  await atTopAccessible(page);
  await shoot(page, 'en-branch-board');

  await page
    .getByRole('navigation', { name: 'Platform sections' })
    .getByRole('link', { name: 'Reports' })
    .click();
  await expect(page.getByRole('heading', { name: 'Reports', level: 2 })).toBeVisible();
  await expect(page.locator('table').first()).toBeVisible();
  await atTopAccessible(page);
  await shoot(page, 'en-reports');
});
