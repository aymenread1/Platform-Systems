import type { Role } from '@beh/shared';
import { ROLE_LABEL } from '../lib/router.ts';

export interface SessionControls {
  role: Role;
  onSignOut: () => void;
  signingOut: boolean;
  signOutError: string;
}

/** Branded top bar; with a session it also shows the role and the sign-out button. */
export function TopBar({ session }: { session?: SessionControls }) {
  return (
    <header class="top">
      <div class="wrap bar">
        <div class="brand">
          <img class="logo" src="/logo.svg" alt="Innovation Core" width={138} height={34} />
          <div>
            <h1>Banking English Hub</h1>
            <small>الإنجليزية المصرفية للصفوف الأمامية</small>
          </div>
        </div>
        {session && (
          <div class="who">
            <span class="role">{ROLE_LABEL[session.role]}</span>
            <button
              type="button"
              class="btn ghost"
              aria-busy={session.signingOut}
              onClick={session.onSignOut}
            >
              {session.signingOut ? 'جارٍ الخروج…' : 'تسجيل الخروج'}
            </button>
          </div>
        )}
      </div>
      {session?.signOutError && (
        <div class="wrap">
          <p class="msg err" role="alert">
            {session.signOutError}
          </p>
        </div>
      )}
    </header>
  );
}
