import { useEffect, useRef, useState } from 'preact/hooks';
import { fetchMe } from '../lib/auth.ts';
import { hrefFor, ROLE_TABS, resolveTab } from '../lib/router.ts';
import { type SessionControls, TopBar } from '../ui/top-bar.tsx';

const TITLE = 'Banking English Hub';

/** Current location.hash, updated on navigation; each navigation re-checks the session. */
function useHash(): string {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const onChange = () => {
      setHash(location.hash);
      // A 401 here (expired, revoked or signed out elsewhere) returns the app to sign-in.
      void fetchMe();
    };
    addEventListener('hashchange', onChange);
    return () => removeEventListener('hashchange', onChange);
  }, []);
  return hash;
}

/** Placeholder for a section a later task builds. */
function Soon() {
  return (
    <div class="card soon">
      <span class="pill">قريبًا</span>
      <p class="soon-text">هذا القسم قيد الإعداد وسيتوفر قريبًا.</p>
    </div>
  );
}

/** App shell after sign-in: top bar, the role's tabs, one view at a time. */
export function Shell({ session }: { session: SessionControls }) {
  const hash = useHash();
  const tabs = ROLE_TABS[session.role];
  const tab = resolveTab(session.role, hash);
  const heading = useRef<HTMLHeadingElement>(null);
  const first = useRef(true);

  useEffect(() => {
    document.title = `${tab.label} · ${TITLE}`;
    // Move focus to the new view's heading on navigation, not on first paint.
    if (!first.current) heading.current?.focus();
    first.current = false;
  }, [tab.key, tab.label]);
  useEffect(
    () => () => {
      document.title = TITLE;
    },
    [],
  );

  return (
    <>
      <TopBar session={session} />
      <nav class="tabs" aria-label="أقسام المنصة">
        <div class="wrap">
          {tabs.map((t) => (
            <a
              key={t.key}
              class="tab"
              href={hrefFor(t)}
              aria-current={t.key === tab.key ? 'page' : undefined}
            >
              {t.label}
            </a>
          ))}
        </div>
      </nav>
      <main id="main">
        <div class="wrap">
          <h2 ref={heading} tabIndex={-1}>
            {tab.label}
          </h2>
          <Soon />
        </div>
      </main>
    </>
  );
}
