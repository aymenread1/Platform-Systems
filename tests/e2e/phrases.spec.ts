// T-12 / FR-12, FR-13 (UI): a trainee searches the phrase bank in English and Arabic (case, hamza and
// tashkeel ignored), filters by unit, copies a phrase (with the fallback message where the
// clipboard is missing) and listens (en-GB through speechSynthesis; the button is hidden where it
// is missing). axe-clean and screenshots at 360 and 1280px, light and dark.
import { expect, type Page, test } from '@playwright/test';
import { PHRASE_USERS } from './global-setup.ts';
import { expectAccessible, shoot, signIn } from './support.ts';

const ackButton = 'أقرّ بأنني اطّلعت على إشعار الخصوصية';

/** `ack` is false for a trainee who already acknowledged the privacy notice in an earlier test. */
async function openPhrases(page: Page, email: string, ack = true): Promise<void> {
  await page.goto('/');
  await signIn(page, email);
  if (ack) await page.getByRole('button', { name: ackButton }).click();
  const nav = page.getByRole('navigation', { name: 'أقسام المنصة' });
  await nav.getByRole('link', { name: 'العبارات' }).click();
  await expect(page).toHaveURL(/#\/phrases$/);
}

const search = (page: Page) => page.getByLabel('بحث في العبارات');
const status = (page: Page) => page.getByRole('status').filter({ hasText: /عبارة|عبارات|عبارتان/ });
const rows = (page: Page) => page.getByRole('list').locator('li.phrase');

async function accessibleAtTop(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 0));
  await expectAccessible(page);
}

test('FR-12: search in English and Arabic, normalised; unit filter; axe and screenshots 360/1280', async ({
  page,
}) => {
  await openPhrases(page, PHRASE_USERS[0]);
  await expect(status(page)).toHaveText('50 عبارة');
  await expect(rows(page)).toHaveCount(50);
  await expect(page.getByLabel('الوحدة').locator('option')).toHaveCount(11);
  await accessibleAtTop(page);
  await shoot(page, 'phrases-all');

  await search(page).fill('TRANSFER');
  await expect(status(page)).toHaveText('3 عبارات');
  await expect(rows(page)).toHaveCount(3);
  await expect(rows(page).first()).toContainText(
    'The transfer will arrive on the fifteenth of March.',
  );
  await accessibleAtTop(page);
  await shoot(page, 'phrases-transfer');

  // Arabic with hamza and ta marbuta spelled differently from the stored text.
  await search(page).fill('ساوقف بطاقتك');
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).first()).toContainText("I'll block your card right away.");
  await search(page).fill('الحواله');
  await expect(status(page)).toHaveText('عبارتان');

  // Unit filter combines with the search.
  await page.getByLabel('الوحدة').selectOption({ index: 4 });
  await search(page).fill('transfer');
  await expect(rows(page)).toHaveCount(2);
  await page.getByLabel('الوحدة').selectOption({ index: 1 });
  await expect(status(page)).toHaveText('لا توجد عبارات مطابقة');
  await expect(rows(page)).toHaveCount(0);
  await accessibleAtTop(page);
  await shoot(page, 'phrases-empty');

  // A query over 100 characters is cut, not refused.
  await page.getByLabel('الوحدة').selectOption({ index: 0 });
  await search(page).fill(`transfer${' '.repeat(92)}zzz`);
  await expect(rows(page)).toHaveCount(3);

  await search(page).fill('');
  await expect(rows(page)).toHaveCount(50);
  await page.emulateMedia({ colorScheme: 'dark' });
  await accessibleAtTop(page);
  await shoot(page, 'phrases-all-dark');
});

test('FR-12: copy puts the English phrase on the clipboard and says so', async ({
  page,
  context,
  browserName,
}) => {
  // Playwright can grant clipboard permissions in Chromium and Firefox only; in WebKit the page's
  // own writeText (allowed on a click) is recorded instead, so the same text is checked.
  const recorded = browserName === 'webkit';
  if (recorded) {
    await page.addInitScript(() => {
      const w = window as unknown as { copied?: string };
      const real = navigator.clipboard.writeText.bind(navigator.clipboard);
      navigator.clipboard.writeText = (text: string) => {
        w.copied = text;
        return real(text);
      };
    });
  } else await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await openPhrases(page, PHRASE_USERS[0], false);
  await search(page).fill('beneficiary');
  await expect(rows(page)).toHaveCount(1);
  await page
    .getByRole('button', { name: "نسخ: Could you confirm the beneficiary's name and bank?" })
    .click();
  await expect(page.getByText('تم نسخ العبارة.')).toBeVisible();
  const clip = await page.evaluate(
    (r) => (r ? (window as unknown as { copied?: string }).copied : navigator.clipboard.readText()),
    recorded,
  );
  expect(clip).toBe("Could you confirm the beneficiary's name and bank?");
});

test('FR-12: without a clipboard API copy says to copy by hand; nothing is lost', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
  });
  await openPhrases(page, PHRASE_USERS[1]);
  await search(page).fill('beneficiary');
  await expect(rows(page)).toHaveCount(1);
  await page.getByRole('button', { name: /^نسخ:/ }).click();
  await expect(
    page.getByText('النسخ غير متاح في هذا المتصفح. حدّد العبارة وانسخها يدويًا.'),
  ).toBeVisible();
  await expect(rows(page)).toHaveCount(1);
});

test('FR-13: the listen button reads the phrase in en-GB; hidden without speechSynthesis', async ({
  page,
  browser,
}) => {
  await page.addInitScript(() => {
    const spoken: Array<{ text: string; lang: string }> = [];
    const fakes = {
      spoken,
      speechSynthesis: {
        cancel() {},
        speak: (u: { text: string; lang: string }) => spoken.push(u),
      },
      SpeechSynthesisUtterance: class {
        lang = '';
        rate = 1;
        text: string;
        constructor(text: string) {
          this.text = text;
        }
      },
    };
    for (const [name, value] of Object.entries(fakes)) {
      Object.defineProperty(window, name, { value, configurable: true });
    }
  });
  await openPhrases(page, PHRASE_USERS[1], false);
  await search(page).fill('beneficiary');
  await expect(rows(page)).toHaveCount(1);
  await page.getByRole('button', { name: /^استمع:/ }).click();
  const spoken = await page.evaluate(
    () => (window as unknown as { spoken: Array<{ text: string; lang: string }> }).spoken,
  );
  expect(spoken).toEqual([
    { text: "Could you confirm the beneficiary's name and bank?", lang: 'en-GB', rate: 0.92 },
  ]);

  const bare = await browser.newContext();
  const other = await bare.newPage();
  await other.addInitScript(() => {
    Reflect.deleteProperty(window, 'speechSynthesis');
    Reflect.deleteProperty(window, 'SpeechSynthesisUtterance');
  });
  await other.goto('/');
  await signIn(other, PHRASE_USERS[1]);
  await other
    .getByRole('navigation', { name: 'أقسام المنصة' })
    .getByRole('link', { name: 'العبارات' })
    .click();
  await expect(rows(other)).toHaveCount(50);
  await expect(other.getByRole('button', { name: /^استمع:/ })).toHaveCount(0);
  await expect(other.getByRole('button', { name: /^نسخ:/ }).first()).toBeVisible();
  await bare.close();
});
