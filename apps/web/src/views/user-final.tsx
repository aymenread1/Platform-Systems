import type { AdminFinal } from '@beh/shared';
import { useCallback, useState } from 'preact/hooks';
import { USER_FINAL as T } from '../i18n/user-final.ts';
import {
  finalErrorText,
  formatDate,
  loadAdminFinal,
  resetFinal,
  revokeCertificate,
} from '../lib/final.ts';
import { fill } from '../lib/i18n.ts';
import { Fill } from '../ui/form.tsx';
import { useLoad } from '../ui/use-admin.ts';
import '../styles/final.css';

type Cert = NonNullable<AdminFinal['certificate']>;

function RevokeForm(p: { cert: Cert; userName: string; onDone: (text: string) => void }) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const id = `rv-${p.cert.id}`;
  const send = async (e: Event) => {
    e.preventDefault();
    if (busy) return;
    const text = reason.trim();
    if (text.length < 1 || text.length > 500) return setError(T.reasonInvalid);
    setBusy(true);
    const res = await revokeCertificate(p.cert.id, text);
    setBusy(false);
    if (res.ok) return p.onDone(fill(T.revokedNotice, { name: p.userName }));
    if (res.error.kind !== 'unauthorized') setError(finalErrorText(res.error));
  };
  return (
    <form class="field" onSubmit={(e) => void send(e)} noValidate>
      <label for={id}>{T.reasonLabel}</label>
      <textarea
        id={id}
        class="input"
        maxLength={500}
        rows={2}
        value={reason}
        aria-describedby={`${id}-err`}
        onInput={(e) => setReason((e.target as HTMLTextAreaElement).value)}
      />
      <p class="msg err" id={`${id}-err`} role="alert">
        {error}
      </p>
      <button type="submit" class="btn ghost" aria-busy={busy}>
        {T.revoke}
      </button>
    </form>
  );
}

function CertLine({ c }: { c: Cert }) {
  return (
    <p>
      <Fill
        text={T.certLine}
        vars={{
          serial: (
            <bdi class="en" dir="ltr">
              {c.serial}
            </bdi>
          ),
          level: <span class="en">{c.level}</span>,
          date: formatDate(c.issuedAt),
        }}
      />
      {c.revokedAt && <span class="pill off"> {T.revoked}</span>}
    </p>
  );
}

/** FR-18 / FR-19 (bank_admin): a trainee's final attempts and certificate — reset, revoke. */
export function UserFinal(p: { userId: string; userName: string }) {
  const { data, error, reload } = useLoad(useCallback(() => loadAdminFinal(p.userId), [p.userId]));
  const [notice, setNotice] = useState('');
  const done = (text: string) => {
    setNotice(text);
    void reload();
  };
  const reset = async () => {
    const res = await resetFinal(p.userId);
    if (res.ok) done(fill(T.resetNotice, { name: p.userName, n: res.value.attemptsLeft }));
    else if (res.error.kind !== 'unauthorized') setNotice(finalErrorText(res.error));
  };
  if (error) return <p class="msg err fx-panel">{error}</p>;
  if (!data) return <p class="status fx-panel">{T.loading}</p>;
  const cert = data.certificate;
  return (
    <div class="fx-panel">
      <p class="msg ok" role="status">
        {notice}
      </p>
      <p>{fill(T.attempts, { used: data.attemptsUsed, left: data.attemptsLeft })}</p>
      <button type="button" class="btn ghost" onClick={() => void reset()}>
        {T.reset}
      </button>
      {cert ? <CertLine c={cert} /> : <p>{T.noCert}</p>}
      {cert && !cert.revokedAt && <RevokeForm cert={cert} userName={p.userName} onDone={done} />}
    </div>
  );
}
