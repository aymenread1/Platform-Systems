import { PROGRAM_NAME_AR, PROGRAM_NAME_EN } from '@beh/shared';
import type { PublicRow } from './repo.ts';

/**
 * FR-20: the public verification page, rendered on the server. Arabic RTL, no script at all, and
 * one same-origin stylesheet (/verify.css), so it passes the app's CSP unchanged. Every value is
 * HTML-escaped. It shows status, holder name, programme, serial and issue date — never e-mail,
 * bank, level or scores.
 */

const ESC: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
/** Escapes text for HTML content and attribute values. O(n). */
export const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => ESC[c] as string);

/** «31 ديسمبر 2026» in the Gregorian calendar with Western digits, Riyadh day. O(1). */
export function arabicDate(at: Date): string {
  return new Intl.DateTimeFormat('ar-SA-u-ca-gregory-nu-latn', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Riyadh',
  }).format(at);
}

function page(title: string, main: string): string {
  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} · Banking English Hub</title>
<link rel="stylesheet" href="/verify.css">
</head>
<body>
<header class="top"><span class="brand en" lang="en">Banking English Hub</span></header>
<main id="main">
${main}
</main>
</body>
</html>
`;
}

/** The page for a known certificate (valid or revoked). O(|name|). */
export function verifiedPage(c: PublicRow): string {
  const status = c.revoked
    ? '<p class="status bad" role="status">الشهادة ملغاة</p>'
    : '<p class="status ok" role="status">الشهادة صالحة</p>';
  return page(
    'التحقق من الشهادة',
    `<h1>التحقق من الشهادة</h1>
${status}
<dl class="facts">
<div><dt>الاسم</dt><dd>${escapeHtml(c.holder_name)}</dd></div>
<div><dt>البرنامج</dt><dd>${escapeHtml(PROGRAM_NAME_AR)}<br><bdi class="en" lang="en">${escapeHtml(PROGRAM_NAME_EN)}</bdi></dd></div>
<div><dt>الرقم التسلسلي</dt><dd><bdi class="en" dir="ltr">${escapeHtml(c.serial)}</bdi></dd></div>
<div><dt>تاريخ الإصدار</dt><dd>${escapeHtml(arabicDate(c.issued_at))}</dd></div>
</dl>`,
  );
}

/** The same page for an unknown or malformed token (404). */
export function unknownPage(): string {
  return page(
    'شهادة غير موجودة',
    `<h1>التحقق من الشهادة</h1>
<p class="status bad" role="status">لا توجد شهادة بهذا الرابط. تأكد من نسخ الرابط كاملًا.</p>`,
  );
}

/** Too many verifications from one address (429). */
export function limitedPage(): string {
  return page(
    'طلبات كثيرة',
    `<h1>التحقق من الشهادة</h1>
<p class="status bad" role="status">طلبات كثيرة من هذا الجهاز. حاول بعد دقيقة.</p>`,
  );
}

export const VERIFY_CSS = `:root{--bg:#f6f5fa;--surface:#fff;--ink:#414042;--muted:#5f5f68;--line:#e3e1ea;--purple:#7338c3;--good:#17734a;--good-bg:#e6f5ec;--bad:#b3261e;--bad-bg:#fde8e6}
@media (prefers-color-scheme:dark){:root{--bg:#141319;--surface:#1d1b24;--ink:#eceaf2;--muted:#a9a6b4;--line:#2e2b38;--purple:#a57bea;--good:#5cc98f;--good-bg:#183326;--bad:#ff8a80;--bad-bg:#3a1d1b}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.7 "IBM Plex Sans Arabic",Tajawal,"Segoe UI",sans-serif}
.en{font-family:Montserrat,"Segoe UI",Arial,sans-serif}
.top{background:var(--purple);color:#fff;padding:14px 16px;font-weight:700}
main{max-width:640px;margin:24px auto;padding:0 16px}
h1{font-size:1.4rem;margin:0 0 16px}
.status{margin:0 0 16px;padding:12px 16px;border-radius:12px;font-weight:700}
.ok{background:var(--good-bg);color:var(--good)}
.bad{background:var(--bad-bg);color:var(--bad)}
.facts{margin:0;background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:8px 16px}
.facts div{padding:10px 0;border-bottom:1px solid var(--line)}
.facts div:last-child{border-bottom:0}
dt{color:var(--muted);font-size:.9rem}
dd{margin:0;font-weight:600;overflow-wrap:anywhere}
`;
