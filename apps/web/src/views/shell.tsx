import type { ComponentType } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { CORE } from '../i18n/core.ts';
import { fetchMe } from '../lib/auth.ts';
import { hrefFor, ROLE_TABS, resolveTab } from '../lib/router.ts';
import { type SessionControls, TopBar } from '../ui/top-bar.tsx';
import { openSection, VIEWS } from './section-views.ts';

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
      <span class="pill">{CORE.soonPill}</span>
      <p class="soon-text">{CORE.soonText}</p>
    </div>
  );
}

const loaded = new Map<string, ComponentType>();

function useSection(key: string): ComponentType | 'loading' | 'failed' | null {
  const [, setTick] = useState(0);
  const [failed, setFailed] = useState('');
  const known = key in VIEWS;
  useEffect(() => {
    if (loaded.has(key)) return;
    void openSection(key)?.then((view) => {
      if (!view) return setFailed(key);
      loaded.set(key, view);
      setTick((n) => n + 1);
    });
  }, [key]);
  if (!known) return null;
  if (failed === key) return 'failed';
  return loaded.get(key) ?? 'loading';
}

function Section({ tabKey }: { tabKey: string }) {
  const View = useSection(tabKey);
  if (View === null) return <Soon />;
  if (View === 'loading') {
    return (
      <p class="status" role="status" aria-live="polite">
        {CORE.loading}
      </p>
    );
  }
  if (View === 'failed') {
    return (
      <div class="card">
        <p class="status error" role="alert">
          {CORE.sectionFailed}
        </p>
        <button type="button" class="btn" onClick={() => location.reload()}>
          {CORE.reloadPage}
        </button>
      </div>
    );
  }
  return <View />;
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
      <nav class="tabs" aria-label={CORE.sections}>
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
          <Section key={tab.key} tabKey={tab.key} />
        </div>
      </main>
    </>
  );
}
