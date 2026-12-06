// T-00, adapted in T-06: the home page is now the sign-in view (the old "connected to the database"
// card is gone), so the database check moved to the health API itself, and the failure/retry path is
// the app's first call failing. Gate FIX-01: that call is now /session (signed out = 200, no 401 in
// the console), the page loads nothing from another origin, and assets arrive compressed.
import { healthResponseSchema } from '@beh/shared';
import { expect, test } from '@playwright/test';

const signInHeading = 'تسجيل الدخول';

test('NFR-07 (T-00): health API reports the database up', async ({ request }) => {
  const res = await request.get('/api/v1/health');
  expect(res.status()).toBe(200);
  expect(healthResponseSchema.safeParse(await res.json()).success).toBe(true);
});

test('NFR-13 (T-00): home is the rtl sign-in page with no console errors and no failed request', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('response', (r) => {
    if (r.status() >= 400) errors.push(`${r.status()} ${r.url()}`);
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: signInHeading })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page).toHaveTitle('Banking English Hub');
  expect(errors).toEqual([]);
});

test('NFR-07 (T-00): server failure shows message and retry recovers', async ({ page }) => {
  let fail = true;
  await page.route('**/api/v1/session', (route) =>
    fail ? route.fulfill({ status: 503, body: '{}' }) : route.continue(),
  );
  await page.goto('/');
  await expect(page.getByRole('status')).toHaveText('تعذّر الاتصال بالخادم');
  fail = false;
  await page.getByRole('button', { name: 'إعادة المحاولة' }).click();
  await expect(page.getByRole('heading', { name: signInHeading })).toBeVisible();
});

test('NFR-07 (T-00): network failure shows the same message', async ({ page }) => {
  await page.route('**/api/v1/session', (route) => route.abort('connectionrefused'));
  await page.goto('/');
  await expect(page.getByRole('status')).toHaveText('تعذّر الاتصال بالخادم');
});

for (const width of [360, 1280]) {
  test(`NFR-13 (T-00): no horizontal overflow at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: signInHeading })).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);
  });
}

test('NFR-11 (T-00): SPA fallback for pages, problem+json 404 for unknown api', async ({
  page,
  request,
}) => {
  await page.goto('/some/deep/link');
  await expect(page.getByRole('heading', { name: signInHeading })).toBeVisible();
  const res = await request.get('/api/v1/nope');
  expect(res.status()).toBe(404);
  expect(res.headers()['content-type']).toContain('application/problem+json');
});

test('NFR-10: the built page references and loads nothing from another origin; fonts are ours', async ({
  page,
  request,
  baseURL,
}) => {
  const html = await (await request.get('/')).text();
  expect(html).not.toMatch(/(?:https?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}/i);
  expect(html).toMatch(
    /<link rel="preload" href="\/assets\/ibm-plex-sans-arabic-arabic-400-normal-/,
  );
  // FIX-28: Montserrat 400 draws the Latin glyphs of every page (spaces and digits in Arabic text
  // too), so it starts with the HTML instead of after the first layout.
  expect(html).toMatch(/<link rel="preload" href="\/assets\/montserrat-latin-400-normal-/);
  const origins = new Set<string>();
  page.on('request', (r) => {
    origins.add(new URL(r.url()).origin);
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: signInHeading })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  expect([...origins]).toEqual([new URL(baseURL ?? '').origin]);
  const loaded = await page.evaluate(() =>
    [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family),
  );
  expect(loaded).toContain('IBM Plex Sans Arabic');
});

test('NFR-11: the initial script arrives pre-compressed (br, else gzip) and is cached immutably', async ({
  request,
}) => {
  const html = await (await request.get('/')).text();
  const script = /<script type="module" crossorigin src="([^"]+)"/.exec(html)?.[1] ?? '';
  expect(script).toMatch(/^\/assets\/index-[\w-]{8,}\.js$/);
  const cases: Array<[string, string]> = [
    ['gzip, deflate, br, zstd', 'br'],
    ['gzip', 'gzip'],
  ];
  for (const [accept, encoding] of cases) {
    const res = await request.get(script, { headers: { 'accept-encoding': accept } });
    expect(res.headers()['content-encoding']).toBe(encoding);
    expect(res.headers().vary).toMatch(/accept-encoding/i);
    expect(res.headers()['cache-control']).toBe('public, max-age=31536000, immutable');
  }
  const page = await request.get('/', { headers: { 'accept-encoding': 'br' } });
  expect(page.headers()['cache-control']).toBe('no-store');
});

test('NFR-11: /session is preloaded with the page and fetched once; the shell chunk is modulepreloaded', async ({
  page,
  request,
  browserName,
}) => {
  const html = await (await request.get('/')).text();
  expect(html).toContain('<link rel="preload" href="/api/v1/session" as="fetch" crossorigin');
  expect(html).toMatch(/<link rel="modulepreload" href="\/assets\/shell-[\w-]+\.js">/);
  let calls = 0;
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/v1/session') calls++;
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: signInHeading })).toBeVisible();
  // WebKit does not hand a `preload as=fetch` response to the page's fetch (it asks again): two
  // requests there, still one sign-in page and no error. Every other engine uses the preload.
  expect(calls).toBe(browserName === 'webkit' ? 2 : 1);
});

// FIX-28 (D2-15): Chrome's Issues panel showed one "Content security policy" entry on every page:
// zod's JIT probe (`new Function('')`) on the first parse, caught by zod but still reported as an
// eval violation of `script-src 'self'`. The page must raise no CSP violation at all.
test('FR-02 (CSP): the page raises no CSP violation (no eval probe) while it boots and parses /session', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const seen: string[] = [];
    Object.defineProperty(window, '__cspViolations', { value: seen });
    document.addEventListener('securitypolicyviolation', (e) =>
      seen.push(`${e.effectiveDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}`),
    );
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: signInHeading })).toBeVisible();
  await page.waitForLoadState('networkidle');
  const violations = await page.evaluate(
    () => (window as unknown as { __cspViolations: string[] }).__cspViolations,
  );
  expect(violations).toEqual([]);
});
