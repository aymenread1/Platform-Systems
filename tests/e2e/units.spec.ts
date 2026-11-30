// T-09 / FR-09 (UI): a trainee opens a unit, answers 1/3 and sees the server's correction and
// «أعد المحاولة», then answers 3/3 and the list shows the unit as completed. axe-clean and
// screenshots at 360 and 1280px on every step; the listening buttons are hidden where
// speechSynthesis is missing.
import { expect, type Page, test } from '@playwright/test';
import { openDbs } from '../integration/helpers.ts';
import { type UnitKey, unitKeys } from '../integration/units-helpers.ts';
import { UNITS_USERS } from './global-setup.ts';
import { expectAccessible, shoot, signIn } from './support.ts';

const ackButton = 'أقرّ بأنني اطّلعت على إشعار الخصوصية';
let unit: UnitKey;

test.beforeAll(async () => {
  // The answer key, read as the owner: the browser never receives it before grading.
  const dbs = openDbs();
  try {
    unit = (await unitKeys(dbs))[0] as UnitKey;
  } finally {
    await dbs.db.end();
    await dbs.owner.end();
  }
});

async function openUnits(page: Page, email: string): Promise<void> {
  await page.goto('/');
  await signIn(page, email);
  await page.getByRole('button', { name: ackButton }).click();
  const nav = page.getByRole('navigation', { name: 'أقسام المنصة' });
  await nav.getByRole('link', { name: 'الوحدات' }).click();
  await expect(page).toHaveURL(/#\/units$/);
}

/**
 * axe at the top of the page: further down, the sticky tab bar covers part of a target while it
 * scrolls under it, which axe reports as target-size.
 */
async function accessibleAtTop(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 0));
  await expectAccessible(page);
}

/** Answers the quiz with the first `right` questions right, the others wrong, then submits. */
async function answer(page: Page, right: number): Promise<void> {
  for (const [i, q] of unit.questions.entries()) {
    const group = page.locator('fieldset.un-q').nth(i);
    const option = i < right ? q.correct : (q.correct + 1) % q.options;
    // Keyboard: focus the option and press Enter.
    await group.locator('.opt').nth(option).focus();
    await page.keyboard.press('Enter');
    await expect(group.locator('.opt').nth(option)).toHaveAttribute('aria-pressed', 'true');
  }
  await page.getByRole('button', { name: 'إرسال الإجابات' }).click();
}

test('FR-09: 1/3 shows the correction and retry; 3/3 completes the unit; axe-clean at 360/1280px', async ({
  page,
}) => {
  await openUnits(page, UNITS_USERS[0]);
  await expect(page.getByText('أكملت 0 من 10 وحدات.')).toBeVisible();
  await expect(page.locator('.un-card')).toHaveCount(10);
  await expect(page.getByText('قريبًا', { exact: true })).toHaveCount(0);
  await accessibleAtTop(page);
  await shoot(page, 'units-list');

  await page.getByRole('button', { name: 'ابدأ الوحدة' }).first().click();
  await expect(page.getByRole('heading', { name: /الانطباع الأول على الكاونتر/ })).toBeFocused();
  await expect(page.locator('.phrase')).toHaveCount(5);
  await expect(page.locator('fieldset.un-q')).toHaveCount(3);
  await expect(page.getByRole('button', { name: 'إرسال الإجابات' })).toBeDisabled();
  await accessibleAtTop(page);
  await shoot(page, 'units-detail');

  await answer(page, 1);
  const fb = page.locator('.fb');
  await expect(fb).toHaveText('1 من 3 إجابات صحيحة. راجع العبارات وأعد المحاولة.');
  await expect(fb).toBeFocused();
  // The correction: the right option of each question, and the wrong choices marked.
  await expect(page.locator('.opt.right')).toHaveCount(3);
  await expect(page.locator('.opt.wrong')).toHaveCount(2);
  await expect(page.locator('.opt.right').first()).toContainText('الإجابة الصحيحة');
  await expect(page.locator('.opt').first()).toBeDisabled();
  await accessibleAtTop(page);
  await shoot(page, 'units-wrong');

  await page.getByRole('button', { name: 'أعد المحاولة' }).click();
  await expect(page.locator('.opt.right')).toHaveCount(0);
  await answer(page, 3);
  await expect(fb).toHaveText('3 من 3 إجابات صحيحة. أُضيفت الوحدة إلى المكتملة.');
  // Focus (and its scroll) lands after the render; wait for it so axe runs at the top.
  await expect(fb).toBeFocused();
  await expect(page.getByRole('button', { name: 'أعد المحاولة' })).toHaveCount(0);
  await accessibleAtTop(page);
  await shoot(page, 'units-passed');

  await page.getByRole('button', { name: 'كل الوحدات' }).click();
  await expect(page.getByText('أكملت 1 من 10 وحدات.')).toBeVisible();
  const first = page.locator('.un-card').first();
  await expect(first.getByText('مكتملة', { exact: true })).toBeVisible();
  await expect(first.getByText('آخر محاولة: 3 من 3 · الأفضل: 3 من 3')).toBeVisible();
  await expect(first.getByRole('button', { name: 'مراجعة الوحدة' })).toBeVisible();
  await accessibleAtTop(page);
  await shoot(page, 'units-completed');
  await page.emulateMedia({ colorScheme: 'dark' });
  await accessibleAtTop(page);
  await shoot(page, 'units-completed-dark');
});

test('FR-09: listening buttons per phrase; hidden without speechSynthesis', async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'speechSynthesis');
    Reflect.deleteProperty(window, 'SpeechSynthesisUtterance');
  });
  await openUnits(page, UNITS_USERS[1]);
  await page.getByRole('button', { name: 'ابدأ الوحدة' }).first().click();
  await expect(page.locator('.phrase')).toHaveCount(5);
  await expect(page.getByRole('button', { name: /^استمع:/ })).toHaveCount(0);
});

test('FR-09: with speechSynthesis each phrase has a labelled listening button', async ({
  page,
}) => {
  await page.addInitScript(() => {
    // A recording stand-in (speechSynthesis is a getter on Window, so define, not assign).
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
  await openUnits(page, UNITS_USERS[2]);
  await page.getByRole('button', { name: 'ابدأ الوحدة' }).first().click();
  const say = page.getByRole('button', { name: /^استمع:/ });
  await expect(say).toHaveCount(5);
  await say.first().click();
  const spoken = await page.evaluate(() => (window as unknown as { spoken: string[] }).spoken);
  expect(spoken).toEqual(['Good morning. How can I help you today?']);
});
