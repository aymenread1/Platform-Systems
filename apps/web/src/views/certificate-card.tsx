import type { Certificate } from '@beh/shared';
import { useEffect, useState } from 'preact/hooks';
import { FINAL_UI } from '../i18n/final.ts';
import { finalErrorText, formatDate, loadCertificate } from '../lib/final.ts';
import { DownloadButton } from '../ui/download-button.tsx';

function Facts({ c, url }: { c: Certificate; url: string }) {
  return (
    <dl class="fx-facts">
      <div>
        <dt>{FINAL_UI.name}</dt>
        <dd>{c.holderName}</dd>
      </div>
      <div>
        <dt>{FINAL_UI.program}</dt>
        <dd>
          {c.programAr}
          <br />
          <bdi class="en" lang="en">
            {c.programEn}
          </bdi>
        </dd>
      </div>
      <div>
        <dt>{FINAL_UI.level}</dt>
        <dd class="en">{c.level}</dd>
      </div>
      <div>
        <dt>{FINAL_UI.serial}</dt>
        <dd>
          <bdi class="en" dir="ltr">
            {c.serial}
          </bdi>
        </dd>
      </div>
      <div>
        <dt>{FINAL_UI.issued}</dt>
        <dd>{formatDate(c.issuedAt)}</dd>
      </div>
      <div>
        <dt>{FINAL_UI.verifyLink}</dt>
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
        {FINAL_UI.certFailed} {error}
      </p>
    );
  }
  if (!c) {
    return (
      <p class="status" role="status">
        {FINAL_UI.certLoading}
      </p>
    );
  }
  const url = `${location.origin}${c.verifyPath}`;
  return (
    <section class="card hl fx-cert" aria-labelledby="fx-cert-title">
      <h3 id="fx-cert-title">{FINAL_UI.certTitle}</h3>
      {c.revoked && (
        <p class="msg err" role="status">
          {FINAL_UI.certRevoked}
        </p>
      )}
      <Facts c={c} url={url} />
      <p class="note">{FINAL_UI.certNote}</p>
      {!c.revoked && (
        <DownloadButton
          path="/learn/certificate/file"
          label={FINAL_UI.download}
          fallbackName={`certificate-${c.serial}.pdf`}
        />
      )}
    </section>
  );
}
