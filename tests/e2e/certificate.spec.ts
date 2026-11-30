// T-21 (FR-19): the certificate template against a committed reference image — the page Chromium
// prints to PDF, rendered at A4 landscape (96 dpi) with fixed data, must match within a small
// pixel tolerance (anti-aliasing). It catches broken Arabic shaping or direction (letters would
// separate or reverse), a lost font (fallback metrics move every line) and layout drift. A PDF
// cannot be rasterised in headless Chromium, so the HTML that becomes the PDF is what is compared;
// certificate-pdf.test.ts checks the PDF itself (fonts, title, shaped glyphs in the text layer).
// The reference was made on Windows Chromium; another OS renders fonts slightly differently, so
// it keeps its own reference (`npx playwright test certificate --update-snapshots` on first run).
import { expect, test } from '@playwright/test';
import { certificateHtml } from '../../apps/server/src/modules/certificates/pdf.ts';
import { SHOTS } from './support.ts';

test('FR-19: the certificate page matches its reference (Arabic shaping, fonts, layout)', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1123, height: 794 });
  const html = await certificateHtml({
    holderName: 'عبدالرحمن بن محمد الفلاني',
    programAr: 'الإنجليزية المصرفية لموظفي الصفوف الأمامية',
    programEn: 'Banking English for Front-Line Staff',
    level: 'B2',
    serial: 'IC-BE-2026-000042',
    issuedAt: new Date('2026-11-30T09:00:00Z'),
    verifyUrl: 'https://hub.example.sa/verify/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde',
  });
  await page.setContent(html, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `${SHOTS}/certificate-a4.png` });
  await expect(page).toHaveScreenshot('certificate.png', { maxDiffPixelRatio: 0.01 });
});
