// T-12 / FR-14 (UI): the trainee's home — level, completion ring, suggested next step and phrase of
// the day. A trainee with no placement is sent to «تحديد المستوى»; after the placement the next step
// becomes the first unit. axe-clean and screenshots at 360 and 1280px, light and dark; the listen
// button of the phrase of the day is hidden where speechSynthesis is missing.
import { expect, type Page, test } from '@playwright/test';
import { HOME_USERS } from './global-setup.ts';
import { expectAccessible, shoot, signIn } from './support.ts';

const ackButton = 'أقرّ بأنني اطّلعت على إشعار الخصوصية';

/** `ack` is false for a trainee who already acknowledged the privacy notice in an earlier test. */
async function openHome(page: Page, email: string, ack = true): Promise<void> {
  await page.goto('/');
  await signIn(page, email);
  if (ack) await page.getByRole('button', { name: ackButton }).click();
  await expect(page.getByRole('heading', { name: 'الخطوة التالية' })).toBeVisible();
}

async function accessibleAtTop(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 0));
  await expectAccessible(page);
}

test('FR-14: a trainee without a placement sees «تحديد المستوى» as the next step; axe 360/1280', async ({
  page,
}) => {
  await openHome(page, HOME_USERS[0]);
  await expect(page.getByText('قريبًا', { exact: true })).toHaveCount(0);
  await expect(page.getByText('مستواك (CEFR): لم يُحدَّد بعد')).toBeVisible();
  await expect(page.getByText('وحدات مكتملة: 0 من 10')).toBeVisible();
  await expect(page.getByRole('img', { name: '0%' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'عبارة اليوم' })).toBeVisible();
  await expect(page.locator('.home-pod-en')).not.toBeEmpty();
  await accessibleAtTop(page);
  await shoot(page, 'home-new');

  await page.emulateMedia({ colorScheme: 'dark' });
  await accessibleAtTop(page);
  await shoot(page, 'home-new-dark');
  await page.emulateMedia({ colorScheme: 'light' });

  // The button opens the placement tab, and the keyboard reaches it.
  const go = page.getByRole('link', { name: 'تحديد المستوى' }).last();
  await go.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/placement$/);
  await expect(page.getByRole('button', { name: 'ابدأ الاختبار' })).toBeVisible();
});

test('FR-14: after the placement the home shows the level and the first unit as the next step', async ({
  page,
}) => {
  await openHome(page, HOME_USERS[1]);
  await page.getByRole('link', { name: 'تحديد المستوى' }).last().click();
  await page.getByRole('button', { name: 'ابدأ الاختبار' }).click();
  for (let i = 1; i <= 12; i++) {
    await expect(page.getByRole('heading', { name: `سؤال ${i} من 12` })).toBeFocused();
    await page.locator('.opt').first().click();
  }
  await page.getByRole('button', { name: 'إرسال الإجابات' }).click();
  await expect(page.getByRole('heading', { name: /^نتيجتك: (A2|B1|B2|C1)/ })).toBeVisible();

  await page
    .getByRole('navigation', { name: 'أقسام المنصة' })
    .getByRole('link', { name: 'الرئيسية' })
    .click();
  await expect(page.getByText(/^مستواك \(CEFR\) · \d{1,3}%$/)).toBeVisible();
  await expect(page.getByText('الوحدة 1:')).toBeVisible();
  await expect(page.getByText('First Impressions at the Counter')).toBeVisible();
  await expect(page.getByRole('link', { name: 'تابع التعلم' })).toBeVisible();
  await accessibleAtTop(page);
  await shoot(page, 'home-placed');
});

test('FR-13/FR-14: the phrase of the day can be listened to, and the button is hidden without speechSynthesis', async ({
  browser,
}) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'speechSynthesis');
    Reflect.deleteProperty(window, 'SpeechSynthesisUtterance');
  });
  await openHome(page, HOME_USERS[0], false);
  await expect(page.getByRole('button', { name: /^استمع:/ })).toHaveCount(0);
  await ctx.close();

  const withSpeech = await browser.newContext();
  const other = await withSpeech.newPage();
  await other.addInitScript(() => {
    const spoken: string[] = [];
    const fakes = {
      spoken,
      speechSynthesis: { cancel() {}, speak: (u: { text: string }) => spoken.push(u.text) },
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
  await openHome(other, HOME_USERS[0], false);
  const phrase = (await other.locator('.home-pod-en').textContent()) ?? '';
  await other.getByRole('button', { name: /^استمع:/ }).click();
  const spoken = await other.evaluate(() => (window as unknown as { spoken: string[] }).spoken);
  expect(spoken).toEqual([phrase]);
  await withSpeech.close();
});
