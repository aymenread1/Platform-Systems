// T-00, adapted in T-06: the home page is now the sign-in view (the old "connected to the database"
// card is gone), so the database check moved to the health API itself, and the failure/retry path is
// the app's first call (/me) failing.
import { healthResponseSchema } from '@beh/shared';
import { expect, test } from '@playwright/test';

const signInHeading = 'تسجيل الدخول';

test('T-00: health API reports the database up', async ({ request }) => {
  const res = await request.get('/api/v1/health');
  expect(res.status()).toBe(200);
  expect(healthResponseSchema.safeParse(await res.json()).success).toBe(true);
});

test('T-00: home is the rtl sign-in page with no console errors', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => {
    // Signed out, the first /me answers 401 by design; Chromium logs that as a failed resource.
    const expected401 = /status of 401/.test(m.text()) && m.location().url.endsWith('/api/v1/me');
    if (m.type() === 'error' && !expected401) errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: signInHeading })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page).toHaveTitle('Banking English Hub');
  expect(errors).toEqual([]);
});

test('T-00: server failure shows message and retry recovers', async ({ page }) => {
  let fail = true;
  await page.route('**/api/v1/me', (route) =>
    fail ? route.fulfill({ status: 503, body: '{}' }) : route.continue(),
  );
  await page.goto('/');
  await expect(page.getByRole('status')).toHaveText('تعذّر الاتصال بالخادم');
  fail = false;
  await page.getByRole('button', { name: 'إعادة المحاولة' }).click();
  await expect(page.getByRole('heading', { name: signInHeading })).toBeVisible();
});

test('T-00: network failure shows the same message', async ({ page }) => {
  await page.route('**/api/v1/me', (route) => route.abort('connectionrefused'));
  await page.goto('/');
  await expect(page.getByRole('status')).toHaveText('تعذّر الاتصال بالخادم');
});

for (const width of [360, 1280]) {
  test(`T-00: no horizontal overflow at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: signInHeading })).toBeVisible();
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
  await expect(page.getByRole('heading', { name: signInHeading })).toBeVisible();
  const res = await request.get('/api/v1/nope');
  expect(res.status()).toBe(404);
  expect(res.headers()['content-type']).toContain('application/problem+json');
});
