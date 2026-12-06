// T-11 / FR-11 (UI): a trainee opens the simulator, sees the scenarios by level, plays «سائح يصرف
// عملة» step by step (excellent, acceptable, wrong, excellent) with the grade and Arabic feedback
// shown right after each pick, and gets the server's score 5/8 = 63%, then the list shows it as the
// latest (official) result. axe-clean and screenshots at 360 and 1280px; listening reads the
// customer's line where speechSynthesis exists.

import type { Grade } from '@beh/shared';
import { expect, type Page, test } from '@playwright/test';
import { openDbs } from '../integration/helpers.ts';
import { type ScenarioKey, scenarioKeys } from '../integration/scenarios-helpers.ts';
import { SIM_USERS } from './global-setup.ts';
import { expectAccessible, shoot, signIn } from './support.ts';

const ackButton = 'أقرّ بأنني اطّلعت على إشعار الخصوصية';
let fx: ScenarioKey;

test.beforeAll(async () => {
  // The grading key, read as the owner: the browser only learns the grade of an option it picked.
  const dbs = openDbs();
  try {
    fx = (await scenarioKeys(dbs))[0] as ScenarioKey;
  } finally {
    await dbs.db.end();
    await dbs.owner.end();
  }
});

async function openSim(page: Page, email: string): Promise<void> {
  await page.goto('/');
  await signIn(page, email);
  await page.getByRole('button', { name: ackButton }).click();
  const nav = page.getByRole('navigation', { name: 'أقسام المنصة' });
  await nav.getByRole('link', { name: 'المحاكي' }).click();
  await expect(page).toHaveURL(/#\/sim$/);
}

async function accessibleAtTop(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 0));
  await expectAccessible(page);
}

/** Picks the option of `grade` in step `i` with the keyboard. */
async function pick(page: Page, i: number, grade: Grade): Promise<void> {
  const st = fx.steps[i];
  const text = st?.texts.get(st.byGrade[grade]) as string;
  const option = page.locator('button.opt', { hasText: text });
  await option.focus();
  await page.keyboard.press('Enter');
}

const LABEL = { 2: 'ممتاز', 1: 'مقبول', 0: 'يحتاج تحسين' } as const;

test('FR-11: scenarios by level, step-by-step feedback, server score 63%; axe-clean at 360/1280px', async ({
  page,
}) => {
  await openSim(page, SIM_USERS[0]);
  await expect(page.getByRole('heading', { name: 'المستوى B1' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'المستوى B2' })).toBeVisible();
  await expect(page.locator('.sim-card')).toHaveCount(4);
  await accessibleAtTop(page);
  await shoot(page, 'sim-list');

  await page.getByRole('button', { name: 'ابدأ الموقف' }).first().click();
  await expect(page.getByRole('heading', { name: /سائح يصرف عملة/ })).toBeFocused();
  await expect(page.locator('.bubble.cust')).toHaveCount(1);
  await expect(page.locator('.fb')).toHaveCount(0);
  await accessibleAtTop(page);
  await shoot(page, 'sim-step1');

  const grades: Grade[] = [2, 1, 0, 2];
  for (const [i, g] of grades.entries()) {
    await pick(page, i, g);
    const st = fx.steps[i];
    const fb = page.locator('.fb').nth(i);
    await expect(fb).toHaveText(`${LABEL[g]}: ${st?.feedback.get(st.byGrade[g])}`);
    if (i < 3) {
      await expect(fb).toBeFocused();
      if (i === 1) {
        await accessibleAtTop(page);
        await shoot(page, 'sim-feedback');
      }
      await page.getByRole('button', { name: 'الخطوة التالية' }).click();
      await expect(page.locator('.bubble.cust')).toHaveCount(i + 2);
    }
  }
  const score = page.getByRole('heading', { name: /نتيجتك في الموقف/ });
  await expect(score).toHaveText('نتيجتك في الموقف: 63%');
  await expect(score).toBeFocused();
  await expect(page.getByText('5 من 8 نقاط.', { exact: false })).toBeVisible();
  await accessibleAtTop(page);
  await shoot(page, 'sim-result');

  await page.getByRole('button', { name: 'موقف آخر' }).click();
  const first = page.locator('.sim-card').first();
  await expect(first).toContainText('آخر نتيجة (المعتمدة): 63%');
  await expect(first.getByRole('button', { name: 'إعادة الموقف' })).toBeVisible();
  await accessibleAtTop(page);
  await shoot(page, 'sim-list-done');
  await page.emulateMedia({ colorScheme: 'dark' });
  await accessibleAtTop(page);
  await shoot(page, 'sim-list-done-dark');
});

test('FR-11/FR-13: the listen button reads the customer line; hidden without speechSynthesis', async ({
  page,
  browser,
}) => {
  await page.addInitScript(() => {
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
  await openSim(page, SIM_USERS[1]);
  await page.getByRole('button', { name: 'ابدأ الموقف' }).first().click();
  await page.getByRole('button', { name: 'استمع للعميل' }).click();
  const spoken = await page.evaluate(() => (window as unknown as { spoken: string[] }).spoken);
  expect(spoken).toEqual([fx.steps[0]?.prompt]);

  const bare = await browser.newContext();
  const other = await bare.newPage();
  await other.addInitScript(() => {
    Reflect.deleteProperty(window, 'speechSynthesis');
    Reflect.deleteProperty(window, 'SpeechSynthesisUtterance');
  });
  await other.goto('/');
  await signIn(other, SIM_USERS[1]);
  await other
    .getByRole('navigation', { name: 'أقسام المنصة' })
    .getByRole('link', { name: 'المحاكي' })
    .click();
  await other.getByRole('button', { name: 'ابدأ الموقف' }).first().click();
  await expect(other.locator('.bubble.cust')).toHaveCount(1);
  await expect(other.getByRole('button', { name: 'استمع للعميل' })).toHaveCount(0);
  await bare.close();
});
