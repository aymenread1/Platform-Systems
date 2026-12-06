// T-23 / FR-21 (UI): a platform admin opens «المحتوى», goes from the last unit to its quiz,
// edits a question (an empty text first: a focused Arabic error), saves it as draft v2, sees the
// learner preview, publishes it after confirming; a trainee then sees the new text while the
// result of the attempt made before the edit stays as it was. axe-clean and screenshots at
// 360/1280px on each step. The edited content is put back to the seed afterwards.
import { randomUUID } from 'node:crypto';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import { restoreContent } from '../integration/content-helpers.ts';
import { openDbs, unrestricted } from '../integration/helpers.ts';
import { type UnitKey, unitKeys } from '../integration/units-helpers.ts';
import { CONTENT_ADMIN, CONTENT_USER } from './global-setup.ts';
import { expectAccessible, shoot, signIn } from './support.ts';

const ackButton = 'أقرّ بأنني اطّلعت على إشعار الخصوصية';
const NEW_TEXT = 'Which reply sounds the most courteous to a waiting customer?';
let unit: UnitKey;
let unitTitle: string;
let oldText: string;

test.beforeAll(async () => {
  const dbs = openDbs();
  try {
    unit = (await unitKeys(dbs)).at(-1) as UnitKey;
    const [u] = await dbs.owner`select body from content_published where id = ${unit.id}`;
    unitTitle = String(u?.body.title_en);
    const [q] = await dbs.owner`select body from content_published
                                where id = ${(unit.questions[0] as { id: string }).id}`;
    oldText = String(q?.body.text);
    // The trainee's attempt before the edit: 2 of 3 right (the bank id comes from the setup run).
    const [user] = await unrestricted(
      dbs,
      ['users'],
      (tx) => tx`select id, tenant_id from users where email = ${CONTENT_USER}`,
    );
    const bank = String(user?.tenant_id);
    await withTenant(dbs.owner, bank, async (tx) => {
      const answers = unit.questions.map((x) => ({
        questionId: x.id,
        version: x.version,
        answerIndex: x.correct,
      }));
      await tx`insert into quiz_attempts (tenant_id, user_id, unit_id, unit_version, answers,
                                          correct, total, idem_key)
               values (${bank}, ${user?.id}, ${unit.id}, 1, ${tx.json(answers)}, 2, 3,
                       ${randomUUID()})`;
    });
  } finally {
    await dbs.db.end();
    await dbs.owner.end();
  }
});

test.afterAll(async () => {
  const dbs = openDbs();
  try {
    await restoreContent(dbs);
  } finally {
    await dbs.db.end();
    await dbs.owner.end();
  }
});

async function enter(page: Page, email: string): Promise<void> {
  await page.goto('/');
  await signIn(page, email);
  await page.getByRole('button', { name: ackButton }).click();
}

async function check(page: Page, name: string): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 0));
  await expectAccessible(page);
  await shoot(page, name);
}

async function editAndPublish(page: Page): Promise<void> {
  await enter(page, CONTENT_ADMIN);
  await page
    .getByRole('navigation', { name: 'أقسام المنصة' })
    .getByRole('link', { name: 'المحتوى' })
    .click();
  await expect(page.getByRole('list', { name: 'الوحدات' })).toContainText(unitTitle);
  await check(page, 'content-units');

  await page.getByRole('button', { name: `أسئلة الاختبار: ${unitTitle}` }).click();
  const list = page.getByRole('list', { name: 'أسئلة اختبار الوحدة' });
  await expect(list.getByRole('listitem')).toHaveCount(unit.questions.length);
  await list.getByRole('button', { name: `تحرير ${oldText}` }).click();
  const text = page.getByLabel('نص السؤال');
  await expect(text).toHaveValue(oldText);
  await check(page, 'content-editor');

  await text.fill('');
  await page.getByRole('button', { name: 'حفظ كنسخة جديدة (مسودة)' }).click();
  const summary = page.getByRole('alert').filter({ hasText: 'نص السؤال من 1 إلى 500 حرف.' });
  await expect(summary).toBeFocused();
  await expect(text).toHaveAttribute('aria-invalid', 'true');
  await check(page, 'content-errors');

  await text.fill(NEW_TEXT);
  await page.getByRole('button', { name: 'حفظ كنسخة جديدة (مسودة)' }).click();
  const preview = page.getByRole('region', { name: /معاينة كما يراها المتدرّب \(النسخة 2\)/ });
  await expect(preview).toContainText(NEW_TEXT);
  await expect(preview.locator('li')).toHaveCount(unit.questions[0]?.options ?? 0);
  await check(page, 'content-preview');

  await page.getByRole('button', { name: 'نشر النسخة 2' }).click();
  await expect(page.getByRole('button', { name: 'تأكيد النشر' })).toBeFocused();
  await check(page, 'content-confirm');
  await page.getByRole('button', { name: 'تأكيد النشر' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'نُشرت النسخة 2.' })).toBeVisible();
  await expect(list.getByRole('listitem').first()).toContainText('منشور · نسخة 2');
  await check(page, 'content-published');
}

async function traineeSees(browser: Browser): Promise<void> {
  const page = await (await browser.newContext()).newPage();
  await enter(page, CONTENT_USER);
  await page
    .getByRole('navigation', { name: 'أقسام المنصة' })
    .getByRole('link', { name: 'الوحدات' })
    .click();
  const card = page.locator('.un-card').filter({ hasText: unitTitle });
  await expect(card.getByText('آخر محاولة: 2 من 3')).toBeVisible();
  await card.getByRole('button').first().click();
  await expect(page.locator('fieldset.un-q').first()).toContainText(NEW_TEXT);
  await expect(page.getByText(oldText, { exact: true })).toHaveCount(0);
  await check(page, 'content-trainee');
}

test('FR-21: edit a quiz question, preview, publish; the trainee sees v2, the old result stays', async ({
  page,
  browser,
}) => {
  await editAndPublish(page);
  await traineeSees(browser);
});
