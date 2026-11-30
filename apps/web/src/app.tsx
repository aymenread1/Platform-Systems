import type { MeResponse } from '@beh/shared';
import type { ComponentType } from 'preact';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { setUnauthorizedHandler } from './lib/api.ts';
import { errorText, fetchMe, signOut, TEXT } from './lib/auth.ts';
import type { SessionControls } from './ui/top-bar.tsx';
import { Privacy } from './views/privacy.tsx';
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
        <section class="card narrow" aria-label="حالة التحميل">
          <p role="status" aria-live="polite" class={offline ? 'status error' : 'status'}>
            {offline ? 'تعذّر الاتصال بالخادم' : 'جارٍ التحميل…'}
          </p>
          {offline && (
            <button type="button" class="btn" onClick={onRetry}>
              إعادة المحاولة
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
    if (res.ok || res.error.kind === 'unauthorized') return toSignIn('سجّلت الخروج بنجاح.');
    setSignOutError(errorText(res.error));
  };
  return me ? { role: me.role, onSignOut, signingOut, signOutError } : null;
}

export function App() {
  const [phase, setPhase] = useState<Phase>({ name: 'loading' });
  const toSignIn = useCallback((notice: string) => {
    history.replaceState(null, '', location.pathname);
    setPhase({ name: 'signin', notice });
  }, []);

  const load = useCallback(async (firstLoad: boolean) => {
    setPhase({ name: 'loading' });
    const res = await fetchMe(!firstLoad);
    if (res.ok) {
      const me = res.value;
      return setPhase(me.privacyAcked ? { name: 'shell', me } : { name: 'privacy', me });
    }
    if (res.error.kind === 'unauthorized') return setPhase({ name: 'signin', notice: '' });
    setPhase({ name: 'offline' });
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => toSignIn(TEXT.expired));
    void load(true);
  }, [load, toSignIn]);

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
