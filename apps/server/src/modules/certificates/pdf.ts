import { readFileSync } from 'node:fs';
import QRCode from 'qrcode';
import { BRAND as B, esc, fontFaces } from '../../pdf/html.ts';

// FR-19 / T-21: the certificate as one A4 landscape page in the platform identity — holder name,
// programme (Arabic and English), level, issue date, serial and a QR code of the public verify URL.
// Every value is escaped; the page has no script and loads nothing (fonts and images are inline).

export interface CertificateDoc {
  holderName: string;
  programAr: string;
  programEn: string;
  level: string;
  serial: string;
  issuedAt: Date;
  /** Absolute URL of the public verify page (PUBLIC_BASE_URL + /verify/<token>). */
  verifyUrl: string;
}

let logo: string | null = null;
/** The platform logo (apps/web/public/logo.svg) as a data URL, read once. */
function logoUrl(): string {
  logo ??= `data:image/svg+xml;base64,${readFileSync(
    new URL('../../../../web/public/logo.svg', import.meta.url),
  ).toString('base64')}`;
  return logo;
}

/** «30 نوفمبر 2026», Gregorian with Latin digits, Riyadh calendar day (as on the verify page). */
export const arabicDate = (d: Date) =>
  new Intl.DateTimeFormat('ar-SA-u-ca-gregory-nu-latn', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Riyadh',
  }).format(d);

const CSS = `
@page{size:A4 landscape;margin:0}
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:297mm;height:210mm}
body{font-family:${B.ar};color:${B.ink};background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.sheet{position:relative;width:297mm;height:210mm;overflow:hidden;padding:16mm 20mm 14mm}
.frame{position:absolute;inset:7mm;border:1.2mm solid ${B.purple};border-radius:4mm}
.frame::after{content:'';position:absolute;inset:1.6mm;border:.4mm solid ${B.teal};border-radius:2.6mm}
.arc{position:absolute;border-radius:50%;border-style:solid;border-color:transparent}
.a1{width:150mm;height:150mm;left:-70mm;top:-80mm;border-width:9mm;border-right-color:${B.purple};border-bottom-color:${B.purple};opacity:.12}
.a2{width:110mm;height:110mm;right:-55mm;bottom:-60mm;border-width:7mm;border-left-color:${B.teal};border-top-color:${B.teal};opacity:.18}
.top{position:relative;display:flex;justify-content:space-between;align-items:center}
.top img{height:15mm}
.hub{font-family:${B.en};font-weight:700;font-size:4mm;color:${B.purple};letter-spacing:.3mm}
.body{position:relative;text-align:center;margin-top:9mm}
h1{font-size:13mm;font-weight:700;color:${B.purple};line-height:1.2}
.en{font-family:${B.en}}
.sub{font-family:${B.en};font-weight:600;font-size:4.2mm;color:${B.teal};letter-spacing:1.2mm;text-transform:uppercase;margin-top:1mm}
.lead{font-size:5mm;margin-top:8mm;color:${B.muted}}
.name{font-size:11mm;font-weight:700;margin-top:3mm;line-height:1.35;unicode-bidi:isolate}
.rule{width:110mm;height:.5mm;background:${B.teal};margin:3mm auto 0}
.prog{font-size:6mm;font-weight:700;margin-top:5mm}
.prog-en{font-family:${B.en};font-weight:600;font-size:4mm;color:${B.muted};margin-top:1mm}
.foot{position:absolute;left:22mm;right:22mm;bottom:19mm;display:flex;justify-content:space-between;align-items:flex-end}
.facts{display:flex;gap:9mm}
.fact dt{font-size:3.4mm;color:${B.muted}}
.fact dd{font-size:5mm;font-weight:700;margin-top:.5mm}
.ltr{direction:ltr;unicode-bidi:isolate;font-family:${B.en}}
.qr{display:flex;align-items:center;gap:4mm}
.qr svg{width:30mm;height:30mm;display:block}
.qr p{font-size:3.4mm;color:${B.muted};max-width:52mm;line-height:1.5}
.qr .url{font-size:2.6mm;word-break:break-all;margin-top:1mm}
.org{position:absolute;left:0;right:0;bottom:11.5mm;text-align:center;font-size:3mm;color:${B.muted}}
`;

/** The certificate page. O(n) in the text lengths (plus the QR encoding of the URL). */
export async function certificateHtml(d: CertificateDoc): Promise<string> {
  const qr = await QRCode.toString(d.verifyUrl, {
    type: 'svg',
    errorCorrectionLevel: 'M',
    margin: 0,
    color: { dark: B.ink, light: '#ffffff' },
  });
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<title>${esc(`شهادة ${d.holderName} ${d.serial}`)}</title><style>${fontFaces()}${CSS}</style></head><body>
<main class="sheet"><div class="arc a1"></div><div class="arc a2"></div><div class="frame"></div>
<header class="top"><img src="${logoUrl()}" alt="Innovation Core"><span class="hub" lang="en">Banking English Hub</span></header>
<section class="body">
<h1>شهادة إتمام</h1><p class="sub" lang="en">Certificate of Completion</p>
<p class="lead">تُمنح هذه الشهادة إلى</p>
<p class="name" dir="auto">${esc(d.holderName)}</p><div class="rule"></div>
<p class="lead">لإتمام برنامج</p>
<p class="prog">${esc(d.programAr)}</p><p class="prog-en" lang="en">${esc(d.programEn)}</p>
</section>
<footer class="foot">
<dl class="facts">
<div class="fact"><dt>المستوى عند الإتمام</dt><dd class="ltr">${esc(d.level)}</dd></div>
<div class="fact"><dt>تاريخ الإصدار</dt><dd>${esc(arabicDate(d.issuedAt))}</dd></div>
<div class="fact"><dt>الرقم التسلسلي</dt><dd class="ltr">${esc(d.serial)}</dd></div>
</dl>
<div class="qr">${qr}<p>امسح الرمز للتحقق من صحة الشهادة<span class="url ltr" style="display:block">${esc(d.verifyUrl)}</span></p></div>
</footer>
<p class="org">نواة الابتكار للذكاء الاصطناعي · <span class="en">Innovation Core</span></p>
</main></body></html>`;
}
