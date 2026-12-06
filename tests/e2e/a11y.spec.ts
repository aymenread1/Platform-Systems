// T-06 / NFR-12, NFR-13: axe (WCAG 2.2 AA rules) on every view of the shell, light and dark, and
// screenshots at 360px and 1280px (test-results/screens) with no horizontal overflow and every
// visible control at least 44px tall.
import { expect, test } from '@playwright/test';
import { askForCode, codeField, expectAccessible, readCode, shoot } from './support.ts';

test('NFR-12/NFR-13: sign-in, code step, privacy notice and shell are axe-clean at 360 and 1280px', async ({
  page,
}) => {
  const email = 'trainee@bank-b.sa';
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'تسجيل الدخول' })).toBeVisible();
  await expectAccessible(page);
  await shoot(page, 'sign-in');

  await askForCode(page, email);
  await codeField(page).fill('12');
  await page.getByRole('button', { name: 'دخول', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expectAccessible(page);
  await shoot(page, 'code-step-error');

  await codeField(page).fill(await readCode(email));
  await page.getByRole('button', { name: 'دخول', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'إشعار الخصوصية' })).toBeVisible();
  await expectAccessible(page);
  await shoot(page, 'privacy');

  await page.getByRole('button', { name: 'أقرّ بأنني اطّلعت على إشعار الخصوصية' }).click();
  await expect(page.getByRole('navigation', { name: 'أقسام المنصة' })).toBeVisible();
  await expectAccessible(page);
  await shoot(page, 'shell-trainee');

  await page.emulateMedia({ colorScheme: 'dark' });
  await expectAccessible(page);
  await shoot(page, 'shell-trainee-dark');
});
