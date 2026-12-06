import type { MeResponse } from '@beh/shared';
import type { ComponentType } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { CORE } from './i18n/core.ts';
import { setUnauthorizedHandler } from './lib/api.ts';
import { errorText, fetchSession, noticeOnUnauthorized, signOut, TEXT } from './lib/auth.ts';
import { getLocale, onLocaleChange } from './lib/i18n.ts';
import { preloadSection } from './lib/sections.ts';
import type { SessionControls } from './ui/top-bar.tsx';
import { Privacy } from './views/privacy.tsx';
import { PRELOAD } from './views/section-views.ts';
import { SignIn } from './views/sign-in.tsx';

type Phase =
  | { name: 'loading' }
  | { name: 'offline' }
  | { name: 'signin'; notice: string }
  | { name: 'privacy'; me: MeResponse }
  | { name: 'shell'; me: MeResponse };

type ShellView = ComponentType<{ session: SessionControls }>;

/** The shell (and, later, the role views) is a separate chunk, fetched only after sign-in. */
function useShell(wanted: boolean): ShellView | null | 'failed' {
  const [shell, setShell] = useState<ShellView | null | 'failed'>(null);
  useEffect(() => {
    if (!wanted || shell) return;
    import('./views/shell.tsx').then(
      (m) => setShell(() => m.Shell),
      () => setShell('failed'),
    );
  }, [wanted, shell]);
  return shell;
}

function Status({ offline, onRetry }: { offline: boolean; onRetry: () => void }) {
  return (
    <main id="main">
      <div class="wrap">
        <section class="card narrow" aria-label={CORE.loadingStatus}>
          <p role="status" aria-live="polite" class={offline ? 'status error' : 'status'}>
            {offline ? CORE.offline : CORE.loading}
          </p>
          {offline && (
            <button type="button" class="btn" onClick={onRetry}>
              {CORE.retry}
            </button>
          )}
        </section>
      </div>
    </main>
  );
}

/** Signed-in controls shared by the privacy view and the shell: role and sign-out. */
function useSignOut(me: MeResponse | null, toSignIn: (notice: string) => void) {
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState('');
  const onSignOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    setSignOutError('');
    const res = await signOut();
    setSigningOut(false);
    if (res.ok || res.error.kind === 'unauthorized') return toSignIn(CORE.signedOut);
    setSignOutError(errorText(res.error));
  };
  return me ? { role: me.role, onSignOut, signingOut, signOutError } : null;
}

/**
 * FR-02: a 401 anywhere returns the app to sign-in with «expired». A request still in flight when
 * the user signed out answers 401 after the sign-out: the sign-in page already shows «signed
 * out», which must not turn into «expired».
 */
function useSessionEnded(phase: Phase['name'], toSignIn: (notice: string) => void) {
  const current = useRef(phase);
  current.current = phase;
  useEffect(() => {
    setUnauthorizedHandler(() => {
      const notice = noticeOnUnauthorized(current.current);
      if (notice !== null) toSignIn(notice);
    });
  }, [toSignIn]);
}

/** FR-25: the whole tree re-renders when the language changes, so every text is re-read. */
function useLocale() {
  const [locale, setLocale] = useState(getLocale());
  useEffect(() => onLocaleChange(setLocale), []);
  return locale;
}

export function App() {
  useLocale();
  const [phase, setPhase] = useState<Phase>({ name: 'loading' });
  const toSignIn = useCallback((notice: string) => {
    history.replaceState(null, '', location.pathname);
    setPhase({ name: 'signin', notice });
  }, []);

  const load = useCallback(
    async (firstLoad: boolean) => {
      setPhase({ name: 'loading' });
      const res = await fetchSession();
      if (!res.ok) return setPhase({ name: 'offline' });
      const me = res.value;
      // Signed out: the first load just shows sign-in; later (after sign-in or the privacy ack)
      // it means the session ended in between.
      if (!me) return firstLoad ? setPhase({ name: 'signin', notice: '' }) : toSignIn(TEXT.expired);
      if (!me.privacyAcked) return setPhase({ name: 'privacy', me });
      // FIX-28: the landing view's chunk and data start now, beside the shell (NFR-11).
      preloadSection(me.role, location.hash, PRELOAD);
      setPhase({ name: 'shell', me });
    },
    [toSignIn],
  );

  useSessionEnded(phase.name, toSignIn);
  useEffect(() => void load(true), [load]);

  const me = phase.name === 'privacy' || phase.name === 'shell' ? phase.me : null;
  const session = useSignOut(me, toSignIn);
  const Shell = useShell(phase.name === 'shell');

  if (phase.name === 'signin') {
    return <SignIn notice={phase.notice} onSignedIn={() => void load(false)} />;
  }
  if (phase.name === 'privacy' && session) {
    return <Privacy session={session} onAcked={() => void load(false)} />;
  }
  if (phase.name === 'shell' && session && typeof Shell === 'function') {
    return <Shell session={session} />;
  }
  // A shell chunk that failed to load (e.g. after a deploy) needs a fresh page, not just /me.
  if (Shell === 'failed') return <Status offline onRetry={() => location.reload()} />;
  return <Status offline={phase.name === 'offline'} onRetry={() => void load(true)} />;
}
