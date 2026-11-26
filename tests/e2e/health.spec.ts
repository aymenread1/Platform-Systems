import { expect, test } from '@playwright/test';

const connected = 'متصل بقاعدة البيانات';

test('T-00: home shows db connected, rtl, no console errors', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await expect(page.getByRole('status')).toHaveText(connected);
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page).toHaveTitle('Banking English Hub');
  expect(errors).toEqual([]);
});

test('T-00: failure shows message and retry recovers', async ({ page }) => {
  let fail = true;
  await page.route('**/api/v1/health', (route) =>
    fail ? route.fulfill({ status: 503, body: '{}' }) : route.continue(),
  );
  await page.goto('/');
  await expect(page.getByRole('status')).toHaveText('تعذّر الاتصال بالخادم');
  fail = false;
  await page.getByRole('button', { name: 'إعادة المحاولة' }).click();
  await expect(page.getByRole('status')).toHaveText(connected);
});

for (const width of [360, 1280]) {
  test(`T-00: no horizontal overflow at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/');
    await expect(page.getByRole('status')).toHaveText(connected);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);
  });
}

test('T-00: SPA fallback for pages, problem+json 404 for unknown api', async ({
  page,
  request,
}) => {
  await page.goto('/some/deep/link');
  await expect(page.getByRole('status')).toBeVisible();
  const res = await request.get('/api/v1/nope');
  expect(res.status()).toBe(404);
  expect(res.headers()['content-type']).toContain('application/problem+json');
});
