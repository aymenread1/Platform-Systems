// Shared e2e steps: read the sign-in code from Mailpit (the real SMTP path), sign in through the UI,
// run axe, and save screenshots.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';

const mailpit = process.env.TEST_MAILPIT_URL ?? '';
export const SHOTS = 'test-results/screens';

const search = (to: string) => `${mailpit}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`;

/** Drops earlier mail to `to`, so the next code read is the one this test asked for. */
export async function clearMail(to: string): Promise<void> {
  expect(mailpit, 'TEST_MAILPIT_URL is required').not.toBe('');
  const res = await fetch(search(to), { method: 'DELETE' });
  expect(res.ok).toBe(true);
}

/** The 6-digit code in the newest mail to `to`, polling until it arrives (up to ~10 s). */
export async function readCode(to: string): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const found = (await (await fetch(search(to))).json()) as { messages: Array<{ ID: string }> };
    const id = found.messages[0]?.ID;
    if (id) {
      const msg = (await (await fetch(`${mailpit}/api/v1/message/${id}`)).json()) as {
        Text: string;
      };
      const code = /\b([0-9]{6})\b/.exec(msg.Text)?.[1];
      if (code) return code;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`no sign-in mail for ${to}`);
}

/** The sign-in labels in each interface language (T-28, FR-25); Arabic is the default. */
const SIGN_IN_TEXT = {
  ar: {
    email: 'البريد الإلكتروني للعمل',
    code: 'رمز الدخول',
    send: 'إرسال رمز الدخول',
    enter: 'دخول',
  },
  en: { email: 'Work email', code: 'Sign-in code', send: 'Send sign-in code', enter: 'Sign in' },
} as const;
type Lang = keyof typeof SIGN_IN_TEXT;

export const emailField = (page: Page, lang: Lang = 'ar') =>
  page.getByLabel(SIGN_IN_TEXT[lang].email);
export const codeField = (page: Page, lang: Lang = 'ar') =>
  page.getByLabel(SIGN_IN_TEXT[lang].code);

/** Step 1 of sign-in: submits the email and waits for the code step. */
export async function askForCode(page: Page, email: string, lang: Lang = 'ar'): Promise<void> {
  await clearMail(email);
  // A client address of its own for this browser context (the server trusts loopback proxies in
  // the e2e run), so sign-ins of different tests never share the per-IP limit.
  const n = Math.floor(Math.random() * 0xffffff);
  await page
    .context()
    .setExtraHTTPHeaders({ 'x-forwarded-for': `10.${n >> 16}.${(n >> 8) & 255}.${n & 255}` });
  await emailField(page, lang).fill(email);
  await page.getByRole('button', { name: SIGN_IN_TEXT[lang].send }).click();
  await expect(codeField(page, lang)).toBeFocused();
}

/** Full sign-in from the sign-in page with the code really mailed to `email`. */
export async function signIn(page: Page, email: string, lang: Lang = 'ar'): Promise<void> {
  await askForCode(page, email, lang);
  await codeField(page, lang).fill(await readCode(email));
  await page.getByRole('button', { name: SIGN_IN_TEXT[lang].enter, exact: true }).click();
}

/** WCAG 2.x A/AA rules; serious or critical findings fail the test. */
export async function expectAccessible(page: Page): Promise<void> {
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const bad = result.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(' | ')}`)).toEqual([]);
}

/** Visible buttons, links and inputs shorter than the 44px touch target. */
const smallTargets = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('button, a, input')]
      .filter((el) => (el as HTMLElement).offsetParent !== null)
      .filter((el) => el.getBoundingClientRect().height < 44)
      .map((el) => el.outerHTML.slice(0, 80)),
  );

/** Screenshots at 360px and 1280px, each checked for horizontal overflow and 44px targets. */
export async function shoot(page: Page, name: string): Promise<void> {
  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    const wide = overflow
      ? await page.evaluate(() =>
          [...document.querySelectorAll('body *')]
            .filter(
              (el) =>
                el.getBoundingClientRect().right > innerWidth + 1 ||
                el.getBoundingClientRect().left < -1,
            )
            .map((el) => el.outerHTML.slice(0, 120)),
        )
      : [];
    expect(overflow, `${name} overflows at ${width}px: ${wide.slice(0, 5).join(' || ')}`).toBe(
      false,
    );
    expect(await smallTargets(page), `${name} at ${width}px`).toEqual([]);
    await page.screenshot({ path: `${SHOTS}/${name}-${width}.png`, fullPage: true });
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}
