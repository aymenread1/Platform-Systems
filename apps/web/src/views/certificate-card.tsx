import type { Certificate } from '@beh/shared';
import { useEffect, useState } from 'preact/hooks';
import { finalErrorText, formatDate, loadCertificate } from '../lib/final.ts';
import { DownloadButton } from '../ui/download-button.tsx';

function Facts({ c, url }: { c: Certificate; url: string }) {
  return (
    <dl class="fx-facts">
      <div>
        <dt>الاسم</dt>
        <dd>{c.holderName}</dd>
      </div>
      <div>
        <dt>البرنامج</dt>
        <dd>
          {c.programAr}
          <br />
          <bdi class="en" lang="en">
            {c.programEn}
          </bdi>
        </dd>
      </div>
      <div>
        <dt>المستوى عند الإتمام</dt>
        <dd class="en">{c.level}</dd>
      </div>
      <div>
        <dt>الرقم التسلسلي</dt>
        <dd>
          <bdi class="en" dir="ltr">
            {c.serial}
          </bdi>
        </dd>
      </div>
      <div>
        <dt>تاريخ الإصدار</dt>
        <dd>{formatDate(c.issuedAt)}</dd>
      </div>
      <div>
        <dt>رابط التحقق</dt>
        <dd>
          <a class="en fx-link" dir="ltr" href={url} target="_blank" rel="noopener noreferrer">
            {url}
          </a>
        </dd>
      </div>
    </dl>
  );
}

/** FR-19: the trainee's certificate — facts, the public verify link and the PDF (with its QR). */
export function CertificateCard() {
  const [c, setC] = useState<Certificate | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    void loadCertificate().then((res) => {
      if (res.ok) setC(res.value);
      else if (res.error.kind !== 'unauthorized') setError(finalErrorText(res.error));
    });
  }, []);
  if (error) {
    return (
      <p class="status error" role="alert">
        تعذّر تحميل الشهادة. {error}
      </p>
    );
  }
  if (!c) {
    return (
      <p class="status" role="status">
        جارٍ تحميل الشهادة…
      </p>
    );
  }
  const url = `${location.origin}${c.verifyPath}`;
  return (
    <section class="card hl fx-cert" aria-labelledby="fx-cert-title">
      <h3 id="fx-cert-title">شهادة إتمام البرنامج</h3>
      {c.revoked && (
        <p class="msg err" role="status">
          ألغى مسؤول التدريب هذه الشهادة.
        </p>
      )}
      <Facts c={c} url={url} />
      <p class="note">
        يمكن لأي جهة التحقق من الشهادة عبر الرابط أعلاه، أو بمسح رمز QR المطبوع على ملف PDF.
      </p>
      {!c.revoked && (
        <DownloadButton
          path="/learn/certificate.pdf"
          label="تنزيل الشهادة (PDF)"
          fallbackName={`certificate-${c.serial}.pdf`}
        />
      )}
    </section>
  );
}
