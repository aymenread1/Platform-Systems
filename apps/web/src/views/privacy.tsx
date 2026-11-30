import { PRIVACY_NOTICE } from '@beh/shared';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ackPrivacy, errorText } from '../lib/auth.ts';
import { type SessionControls, TopBar } from '../ui/top-bar.tsx';

/** FR-23: the notice every user acknowledges before anything else is reachable. */
export function Privacy({ session, onAcked }: { session: SessionControls; onAcked: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);

  const ack = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    const res = await ackPrivacy();
    setBusy(false);
    if (res.ok) return onAcked();
    // A 401 already sent the app back to sign-in; anything else is shown here.
    if (res.error.kind !== 'unauthorized') setError(errorText(res.error));
  };

  return (
    <>
      <TopBar session={session} />
      <main id="main">
        <div class="wrap">
          <article class="card notice" aria-labelledby="privacy-title">
            <h2 id="privacy-title" ref={heading} tabIndex={-1}>
              {PRIVACY_NOTICE.title}
            </h2>
            <p class="lede">اقرأ هذا الإشعار وأقرّ بالاطلاع عليه قبل استخدام المنصة.</p>
            {PRIVACY_NOTICE.sections.map((s) => (
              <section key={s.title}>
                <h3>{s.title}</h3>
                <p>{s.body}</p>
              </section>
            ))}
            <p class="msg err" role="alert">
              {error}
            </p>
            <button type="button" class="btn" aria-busy={busy} onClick={ack}>
              {busy ? 'جارٍ الحفظ…' : 'أقرّ بأنني اطّلعت على إشعار الخصوصية'}
            </button>
          </article>
        </div>
      </main>
    </>
  );
}
