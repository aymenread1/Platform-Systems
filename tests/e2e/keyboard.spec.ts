// FIX-10 / QUALITY (أ) usability: WCAG 2.2 AA keyboard review, automated in every browser project.
// The trainee's core flow (sign-in, privacy notice, every section) and the manager's reports are
// used with the keyboard only (Tab, Shift+Tab, Enter, Space, Escape; no mouse call anywhere).
// On every page each Tab stop must
//   - show a visible focus indicator (an outline of at least 2px, or a box shadow) — 2.4.7;
//   - not be entirely hidden by other content such as the sticky tab bar (some point of it is the
//     topmost element there) — 2.4.11 Focus Not Obscured (Minimum);
// and Tab must visit every visible control and leave the page (no keyboard trap — 2.1.2), with
// Shift+Tab going back one stop. A modal dialog keeps focus inside and Escape closes it, giving
// focus back to the button that opened it. Results: docs/gate/evidence-a11y-keyboard.md.
import { expect, type Locator, type Page, test } from '@playwright/test';
import { KEYBOARD_ADMIN, KEYBOARD_USER } from './global-setup.ts';
import { REPORT_MANAGER_KB } from './reports-seed.ts';
import { clearMail, readCode } from './support.ts';

const ACK = 'أقرّ بأنني اطّلعت على إشعار الخصوصية';
const NAV = 'أقسام المنصة';
const TRAINEE_TABS = [
  'الرئيسية',
  'تحديد المستوى',
  'الوحدات',
  'المفردات',
  'المحاكي',
  'العبارات',
  'الاختبار الختامي',
];

const keys = { tab: 'Tab', back: 'Shift+Tab' };
/**
 * WebKit's Tab, like Safari's default, skips links (Safari users reach them with Option+Tab or
 * «Press Tab to highlight each item», which Playwright's WebKit build cannot set). There the walk
 * covers every other control, and a tab-bar link is focused by script, then opened with Enter.
 */
let linksTabbable = true;
test.beforeEach(({ browserName }) => {
  linksTabbable = browserName !== 'webkit';
});

interface Stop {
  key: string | undefined;
  name: string;
  indicator: boolean;
  visible: boolean;
}

/** The focused element: a stable key, a name, its focus indicator and whether it is obscured. */
function focused(page: Page): Promise<Stop | null> {
  return page.evaluate(async () => {
    // WebKit scrolls a newly focused element into view on the next frame: measure after it.
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body || el === document.documentElement) return null;
    // A key kept on the element itself, so it survives the page re-rendering around it.
    el.dataset.kb ??= String(Math.random()).slice(2);
    const cs = getComputedStyle(el);
    const outline = cs.outlineStyle !== 'none' && Number.parseFloat(cs.outlineWidth) >= 2;
    const r = el.getBoundingClientRect();
    const points = [
      [r.left + r.width / 2, r.top + r.height / 2],
      [r.left + 2, r.top + 2],
      [r.right - 2, r.bottom - 2],
    ] as const;
    const visible = points.some(([x, y]) => {
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
      const hit = document.elementFromPoint(x, y);
      return !!hit && (hit === el || el.contains(hit) || hit.contains(el));
    });
    const name = (el.getAttribute('aria-label') ?? el.textContent ?? el.id ?? '').trim();
    return {
      key: el.dataset.kb,
      name: `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''} «${name.slice(0, 40)}» (outline ${cs.outlineStyle} ${cs.outlineWidth})`,
      indicator: outline || cs.boxShadow !== 'none',
      visible,
    };
  });
}

/** Visible controls Tab must reach (radio groups and controls inside a closed dialog excluded). */
function tabbables(page: Page): Promise<Array<{ key: string; name: string }>> {
  return page.evaluate((links) => {
    const sel =
      (links ? 'a[href], ' : '') +
      'button:not([disabled]), input:not([disabled]):not([type="hidden"]):not([type="radio"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    return [...document.querySelectorAll<HTMLElement>(sel)]
      .filter((el) => el.getClientRects().length > 0 && !el.closest('dialog:not([open]), [inert]'))
      .map((el) => {
        el.dataset.kb ??= String(Math.random()).slice(2);
        const name = (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 40);
        return { key: el.dataset.kb, name: `${el.tagName.toLowerCase()} «${name}»` };
      });
  }, linksTabbable);
}

/**
 * Tabs from the top of the page to its end: every stop has a focus indicator and is not obscured,
 * every visible control is reached, the walk ends (no trap), and Shift+Tab steps back one stop.
 */
async function walkPage(page: Page, label: string): Promise<number> {
  await settle(page);
  await page.evaluate(() => window.scrollTo(0, 0));
  const expected = await tabbables(page);
  await focusEdge(page, 'start'); // the next Tab goes to the first stop
  const seen: Stop[] = [];
  let left = false;
  // A date field takes up to four Tab stops (day, month, year, calendar), hence the margin.
  for (let i = 0; i < 4 * expected.length + 5 && !left; i++) {
    await page.keyboard.press(keys.tab);
    const stop = await focused(page);
    left = !stop || stop.key === seen[0]?.key; // left the page, or came round again
    if (!stop || left) continue;
    expect(stop.indicator, `${label}: no focus indicator on ${stop.name}`).toBe(true);
    expect(stop.visible, `${label}: ${stop.name} is hidden under other content`).toBe(true);
    if (stop.key !== seen.at(-1)?.key) seen.push(stop);
  }
  expect(left, `${label}: Tab never left the page (trap)`).toBe(true);
  const reached = new Set(seen.map((s) => s.key));
  expect(
    expected.filter((e) => !reached.has(e.key)).map((e) => e.name),
    `${label}: controls Tab never reached`,
  ).toEqual([]);
  if (seen.length >= 2) {
    // From the end of the page, Shift+Tab reaches the last stop, then the one before it.
    await focusEdge(page, 'end');
    await page.keyboard.press(keys.back);
    const last = await focused(page);
    expect(last?.key, `${label}: Shift+Tab onto the last stop`).toBe(seen.at(-1)?.key);
    // One stop back (a date field's parts are one control: up to four presses).
    let before = last;
    for (let i = 0; i < 4 && before?.key === last?.key; i++) {
      await page.keyboard.press(keys.back);
      before = await focused(page);
    }
    expect(before?.key, `${label}: Shift+Tab steps back`).toBe(seen.at(-2)?.key);
  }
  return seen.length;
}

/**
 * Waits until the page is done loading and has moved focus where it wants it (a view focuses its
 * heading once its data arrives): no request in flight and the same focused element 3 × 100 ms.
 */
async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  let same = 0;
  let prev = '';
  for (let i = 0; i < 50 && same < 3; i++) {
    const now = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return 'body';
      el.dataset.kb ??= String(Math.random()).slice(2);
      return el.dataset.kb;
    });
    same = now === prev ? same + 1 : 0;
    prev = now;
    await page.waitForTimeout(100);
  }
}

/**
 * Moves the keyboard's starting point to the very start or end of the page: a throwaway,
 * script-focusable marker (tabindex -1, never a Tab stop) is focused there, then removed.
 */
async function focusEdge(page: Page, edge: 'start' | 'end'): Promise<void> {
  await page.evaluate((at) => {
    const mark = document.createElement('span');
    mark.tabIndex = -1;
    if (at === 'start') document.body.prepend(mark);
    else document.body.append(mark);
    mark.focus();
    mark.addEventListener('blur', () => mark.remove(), { once: true });
  }, edge);
}

/** Presses Tab until `target` has focus (at most `max` times). */
async function tabTo(page: Page, target: Locator, max = 80): Promise<void> {
  if (!linksTabbable && (await target.evaluate((el) => el.tagName === 'A'))) {
    await target.focus();
    return;
  }
  for (let i = 0; i < max; i++) {
    await page.keyboard.press(keys.tab);
    if (await target.evaluate((el) => el === document.activeElement)) return;
  }
  throw new Error(`Tab never reached ${target}`);
}

/** Sign-in with the keyboard only: email, Enter, the mailed code, Enter, the privacy notice. */
async function signInByKeyboard(page: Page, email: string): Promise<void> {
  await clearMail(email);
  const n = Math.floor(Math.random() * 0xffffff);
  await page
    .context()
    .setExtraHTTPHeaders({ 'x-forwarded-for': `10.${n >> 16}.${(n >> 8) & 255}.${n & 255}` });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'تسجيل الدخول' })).toBeVisible();
  await walkPage(page, 'sign-in');
  await tabTo(page, page.getByLabel('البريد الإلكتروني للعمل'));
  await page.keyboard.type(email);
  await page.keyboard.press('Enter');
  const code = page.getByLabel('رمز الدخول');
  await expect(code).toBeFocused();
  await walkPage(page, 'sign-in code step');
  await tabTo(page, code);
  await page.keyboard.type(await readCode(email));
  await page.keyboard.press('Enter');
  const ack = page.getByRole('button', { name: ACK });
  await expect(ack).toBeVisible();
  await walkPage(page, 'privacy notice');
  await tabTo(page, ack);
  await page.keyboard.press('Space');
  await expect(page.getByRole('navigation', { name: NAV })).toBeVisible();
}

/** Opens a section from the tab bar with Tab and Enter. */
async function openTab(page: Page, name: string): Promise<void> {
  const link = page.getByRole('navigation', { name: NAV }).getByRole('link', { name, exact: true });
  await settle(page);
  await focusEdge(page, 'start');
  await tabTo(page, link);
  await expect(link).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(link).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('main h2').first()).toBeVisible();
}

test('FIX-10/NFR-12: the trainee core flow by keyboard only — focus visible, never obscured, no trap', async ({
  page,
}) => {
  await signInByKeyboard(page, KEYBOARD_USER);
  for (const name of TRAINEE_TABS) {
    await openTab(page, name);
    await page.waitForLoadState('networkidle');
    expect(await walkPage(page, name)).toBeGreaterThan(linksTabbable ? TRAINEE_TABS.length : 0);
  }
  // A narrow screen: the sticky tab bar must not cover the focused control (2.4.11).
  await page.setViewportSize({ width: 360, height: 640 });
  await openTab(page, 'الوحدات');
  await walkPage(page, 'units at 360px');
});

test('FIX-10/NFR-12: the manager reports by keyboard only — sort with Enter and Space, export reachable', async ({
  page,
}) => {
  await signInByKeyboard(page, REPORT_MANAGER_KB);
  await page.waitForLoadState('networkidle');
  await walkPage(page, 'branch dashboard');
  await openTab(page, 'التقارير');
  await expect(page.locator('table.trainees tbody tr').first()).toBeVisible();
  await walkPage(page, 'reports');
  const header = (name: string) => page.locator('th').filter({ hasText: name });
  await tabTo(page, header('الإكمال').getByRole('button'));
  await page.keyboard.press('Enter');
  await expect(header('الإكمال')).toHaveAttribute('aria-sort', /ascending|descending/);
  await tabTo(page, header('المتوسط').getByRole('button'));
  await page.keyboard.press('Space');
  await expect(header('المتوسط')).toHaveAttribute('aria-sort', /ascending|descending/);
  await expect(page.getByRole('button', { name: 'تصدير Excel' })).toBeVisible();
  await page.setViewportSize({ width: 360, height: 640 });
  await walkPage(page, 'reports at 360px');
});

test('FIX-10/NFR-12: a modal dialog keeps focus inside, and Escape closes it back to its button', async ({
  page,
}) => {
  await signInByKeyboard(page, KEYBOARD_ADMIN);
  await openTab(page, 'المستخدمون');
  await tabTo(page, page.getByLabel('بحث بالاسم أو البريد أو الرقم الوظيفي'));
  await page.keyboard.type(KEYBOARD_USER);
  const list = page.getByRole('list', { name: 'المستخدمون' });
  await expect(list.getByRole('listitem')).toHaveCount(1);
  const opener = list.getByRole('button', { name: /^حذف بيانات .* وإخفاء هويته$/ });
  await tabTo(page, opener);
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  // Every Tab stop while it is open lies inside the dialog (or the browser's own controls).
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press(keys.tab);
    const inside = await dialog.evaluate(
      (d) => document.activeElement === document.body || d.contains(document.activeElement),
    );
    expect(inside, `Tab ${i + 1} left the open dialog`).toBe(true);
    const stop = await focused(page);
    if (stop) expect(stop.indicator, `no focus indicator on ${stop.name}`).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
  await expect(list.getByRole('listitem')).toHaveCount(1);
});
