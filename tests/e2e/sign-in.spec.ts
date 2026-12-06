// T-06: sign-in UI against the real server, real database and real SMTP (Mailpit).
import { expect, test } from '@playwright/test';
import { SIGNOUT_ADMIN } from './global-setup.ts';
import { askForCode, codeField, emailField, readCode, signIn } from './support.ts';

const TRAINEE_TABS = [
  'الرئيسية',
  'تحديد المستوى',
  'الوحدات',
  'المفردات',
  'المحاكي',
  'العبارات',
  'الاختبار الختامي',
];
const ADMIN_TABS = ['الفروع', 'المستخدمون', 'الاستيراد', 'التقارير'];
const ackButton = 'أقرّ بأنني اطّلعت على إشعار الخصوصية';

test('FR-01: invalid email is refused in the browser with an Arabic message, no request sent', async ({
  page,
}) => {
  let calls = 0;
  await page.route('**/api/v1/auth/otp/request', (route) => {
    calls++;
    return route.continue();
  });
  await page.goto('/');
  const send = page.getByRole('button', { name: 'إرسال رمز الدخول' });
  for (const [value, message] of [
    ['', 'أدخل بريدك الإلكتروني.'],
    ['   ', 'أدخل بريدك الإلكتروني.'],
    ['name@bank', 'أدخل بريدًا إلكترونيًا صحيحًا، مثل name@bank.sa.'],
    ['a@b.c', 'أدخل بريدًا إلكترونيًا صحيحًا، مثل name@bank.sa.'],
  ] as const) {
    await emailField(page).fill(value);
    await send.click();
    await expect(page.getByRole('alert')).toHaveText(message);
    await expect(emailField(page)).toHaveAttribute('aria-invalid', 'true');
  }
  expect(calls).toBe(0);
});

test('FR-01: wrong code shows the generic message; a short code is refused in the browser', async ({
  page,
}) => {
  const email = 'manager@bank-a.sa';
  await page.goto('/');
  await askForCode(page, email);
  await expect(codeField(page)).toHaveAttribute('autocomplete', 'one-time-code');
  await expect(codeField(page)).toHaveAttribute('inputmode', 'numeric');
  const real = await readCode(email);
  const wrong = real === '000000' ? '111111' : '000000';
  const enter = page.getByRole('button', { name: 'دخول', exact: true });

  await codeField(page).fill('12345');
  await enter.click();
  await expect(page.getByRole('alert')).toHaveText('الرمز 6 أرقام بالضبط.');

  await codeField(page).fill(wrong);
  await enter.click();
  await expect(page.getByRole('alert')).toHaveText(
    'الرمز غير صحيح أو انتهت صلاحيته. تحقّق منه أو اطلب رمزًا جديدًا.',
  );
  await expect(codeField(page)).toBeFocused();
  // Resend waits for its countdown first.
  await expect(page.getByRole('button', { name: /^إعادة الإرسال بعد \d:\d\d$/ })).toBeVisible();

  // The real code still works (one wrong try out of five), typed in Arabic-Indic digits.
  const arabic = real.replace(/[0-9]/g, (d) => String.fromCharCode(0x660 + Number(d)));
  await codeField(page).fill(arabic);
  await enter.click();
  await expect(page.getByRole('heading', { name: 'إشعار الخصوصية' })).toBeVisible();
});

test('FR-01/FR-23: trainee signs in, meets the privacy gate, then sees the trainee tabs and signs out', async ({
  page,
}) => {
  await page.goto('/#/units');
  await signIn(page, 'trainee@bank-a.sa');
  await expect(page.getByRole('heading', { name: 'إشعار الخصوصية' })).toBeFocused();
  // Nothing else is reachable before the acknowledgement.
  await expect(page.getByRole('navigation')).toHaveCount(0);
  await page.goto('/#/units');
  await expect(page.getByRole('button', { name: ackButton })).toBeVisible();
  await expect(page.getByRole('navigation')).toHaveCount(0);

  await page.getByRole('button', { name: ackButton }).click();
  const nav = page.getByRole('navigation', { name: 'أقسام المنصة' });
  await expect(nav.getByRole('link')).toHaveText(TRAINEE_TABS);
  await expect(page.getByText('متدرّب', { exact: true })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'الوحدات' })).toHaveAttribute('aria-current', 'page');

  // The last trainee section (the final exam, T-19) is built: its view replaces the placeholder.
  await nav.getByRole('link', { name: 'الاختبار الختامي' }).click();
  await expect(page).toHaveURL(/#\/final$/);
  await expect(page.getByRole('heading', { level: 2, name: 'الاختبار الختامي' })).toBeFocused();
  await expect(page.getByText('الوحدات المكتملة:')).toBeVisible();
  await expect(page.getByText('قريبًا', { exact: true })).toHaveCount(0);
  // Another role's page falls back to the trainee's home.
  await page.goto('/#/users');
  await expect(page.getByRole('heading', { level: 2, name: 'الرئيسية' })).toBeVisible();

  await page.getByRole('button', { name: 'تسجيل الخروج' }).click();
  await expect(page.getByRole('heading', { name: 'تسجيل الدخول' })).toBeVisible();
  await expect(page.getByRole('status')).toHaveText('سجّلت الخروج بنجاح.');
  // The session is gone on the server too.
  await page.reload();
  await expect(emailField(page)).toBeVisible();
  expect((await page.request.get('/api/v1/me')).status()).toBe(401);
});

test('FR-01/FR-03: bank admin sees only the bank-admin tabs', async ({ page }) => {
  await page.goto('/');
  await signIn(page, 'admin@bank-a.sa');
  await page.getByRole('button', { name: ackButton }).click();
  const nav = page.getByRole('navigation', { name: 'أقسام المنصة' });
  await expect(nav.getByRole('link')).toHaveText(ADMIN_TABS);
  await expect(page.getByText('مسؤول البنك', { exact: true })).toBeVisible();
  await page.goto('/#/units');
  await expect(page.getByRole('heading', { level: 2, name: 'الفروع' })).toBeVisible();
});

test('FR-02: a 401 anywhere returns to sign-in with an explanation', async ({ page, context }) => {
  await page.goto('/');
  await signIn(page, 'admin@bank-b.sa');
  await page.getByRole('button', { name: ackButton }).click();
  const nav = page.getByRole('navigation', { name: 'أقسام المنصة' });
  await expect(nav.getByRole('link', { name: 'الفروع' })).toBeVisible();
  // T-14: the branches view loads data; let it finish so the 401 comes from the navigation below.
  await expect(page.getByRole('list', { name: 'الفروع' })).toBeVisible();

  await context.clearCookies();
  await nav.getByRole('link', { name: 'المستخدمون' }).click();
  await expect(page.getByRole('heading', { name: 'تسجيل الدخول' })).toBeVisible();
  await expect(page.getByRole('status')).toHaveText('انتهت جلستك. سجّل الدخول مجددًا.');
  await expect(page).toHaveURL(/\/$/);
});

test('FR-02 (gate M2): a 401 that lands after sign-out keeps «signed out», not «expired»', async ({
  page,
}) => {
  await page.goto('/');
  await signIn(page, SIGNOUT_ADMIN);
  await page.getByRole('button', { name: ackButton }).click();
  await expect(page.getByRole('list', { name: 'الفروع' })).toBeVisible();
  // The users list request is held in flight, then answers 401 only after the sign-out.
  let release = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  await page.route('**/api/v1/admin/users?**', async (route) => {
    await held;
    await route.fulfill({
      status: 401,
      contentType: 'application/problem+json',
      body: JSON.stringify({ type: 'about:blank', title: 'Unauthorized', status: 401 }),
    });
  });
  const asked = page.waitForRequest('**/api/v1/admin/users?**');
  await page
    .getByRole('navigation', { name: 'أقسام المنصة' })
    .getByRole('link', { name: 'المستخدمون' })
    .click();
  await asked;
  await page.getByRole('button', { name: 'تسجيل الخروج' }).click();
  await expect(page.getByRole('heading', { name: 'تسجيل الدخول' })).toBeVisible();
  await expect(page.getByRole('status')).toHaveText('سجّلت الخروج بنجاح.');
  const late = page.waitForResponse('**/api/v1/admin/users?**');
  release();
  expect((await late).status()).toBe(401);
  // Let the late answer be handled, then the notice must still be the sign-out one.
  await page.evaluate(() => new Promise((r) => setTimeout(r, 200)));
  await expect(page.getByRole('status')).toHaveText('سجّلت الخروج بنجاح.');
});

test('FR-01: 429 on request shows the wait from Retry-After and locks the button until it ends', async ({
  page,
}) => {
  let calls = 0;
  await page.route('**/api/v1/auth/otp/request', (route) =>
    ++calls === 1
      ? route.fulfill({
          status: 429,
          headers: { 'retry-after': '2', 'content-type': 'application/problem+json' },
          body: JSON.stringify({ type: 'about:blank', title: 'Too Many Requests', status: 429 }),
        })
      : route.fulfill({ status: 202, contentType: 'application/json', body: '{}' }),
  );
  // Fake timers, paused: the countdown only moves when the test advances it.
  await page.clock.install({ time: new Date('2026-12-01T08:00:00Z') });
  await page.goto('/');
  // Pause only once the sign-in form is up: a render still queued on a timer would never run.
  await expect(emailField(page)).toBeVisible();
  await page.clock.pauseAt(new Date('2026-12-01T08:00:10Z'));
  await emailField(page).fill('someone@bank-a.sa');
  await page.getByRole('button', { name: 'إرسال رمز الدخول' }).click();
  await expect(page.getByRole('alert')).toHaveText('محاولات كثيرة. حاول مجددًا بعد 0:02.');
  await page.clock.runFor(100); // one frame, so Preact runs the countdown's effect
  const locked = page.getByRole('button', { name: 'حاول بعد 0:02' });
  await expect(locked).toHaveAttribute('aria-disabled', 'true');
  await locked.click({ force: true }); // aria-disabled: the click is ignored
  await page.clock.runFor(1000);
  await expect(page.getByRole('button', { name: 'حاول بعد 0:01' })).toBeVisible();
  expect(calls).toBe(1);
  await page.clock.runFor(1000);
  const send = page.getByRole('button', { name: 'إرسال رمز الدخول' });
  await expect(send).toHaveAttribute('aria-disabled', 'false');
  await send.click();
  await expect(codeField(page)).toBeVisible();
  await page.clock.runFor(100);
  await expect(codeField(page)).toBeFocused();
  expect(calls).toBe(2);
});

test('FR-01: 429 on verify locks the sign-in button with the server wait', async ({ page }) => {
  await page.route('**/api/v1/auth/otp/request', (route) =>
    route.fulfill({ status: 202, contentType: 'application/json', body: '{}' }),
  );
  await page.route('**/api/v1/auth/otp/verify', (route) =>
    route.fulfill({
      status: 429,
      headers: { 'retry-after': '90', 'content-type': 'application/problem+json' },
      body: '{}',
    }),
  );
  await page.goto('/');
  await emailField(page).fill('someone@bank-a.sa');
  await page.getByRole('button', { name: 'إرسال رمز الدخول' }).click();
  await codeField(page).fill('123456');
  await page.getByRole('button', { name: 'دخول', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('محاولات كثيرة. حاول مجددًا بعد 1:30.');
  await expect(page.getByRole('button', { name: /^حاول بعد 1:[23]\d$/ })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  await page.getByRole('button', { name: 'تغيير البريد' }).click();
  await expect(emailField(page)).toHaveValue('someone@bank-a.sa');
});
