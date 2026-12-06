import type { Role } from '@beh/shared';
import { CORE } from '../i18n/core.ts';
import { getLocale, type Locale, setLocale } from '../lib/i18n.ts';
import { ROLE_LABEL } from '../lib/router.ts';

export interface SessionControls {
  role: Role;
  onSignOut: () => void;
  signingOut: boolean;
  signOutError: string;
}

/** Each language is named in itself, so a reader of either can find the way back. */
const OTHER: Readonly<Record<Locale, { locale: Locale; name: string }>> = {
  ar: { locale: 'en', name: 'English' },
  en: { locale: 'ar', name: 'العربية' },
};

/** FR-25: switches the interface language; the choice is saved for the next visit. */
function LanguageToggle() {
  const other = OTHER[getLocale()];
  return (
    <fieldset class="lang-switch">
      <legend>{CORE.language}</legend>
      <button
        type="button"
        class="btn ghost lang-toggle"
        lang={other.locale}
        onClick={(e) => {
          // Focus stays on the switch, also where a click does not focus a button (Safari).
          e.currentTarget.focus();
          setLocale(other.locale);
        }}
      >
        {other.name}
      </button>
    </fieldset>
  );
}

/** Branded top bar: the language switch, and with a session the role and the sign-out button. */
export function TopBar({ session }: { session?: SessionControls }) {
  return (
    <header class="top">
      <div class="wrap bar">
        <div class="brand">
          <img class="logo" src="/logo.svg" alt="Innovation Core" width={138} height={34} />
          <div>
            <h1>Banking English Hub</h1>
            <small>{CORE.tagline}</small>
          </div>
        </div>
        <div class="who">
          <LanguageToggle />
          {session && <span class="role">{ROLE_LABEL[session.role]}</span>}
          {session && (
            <button
              type="button"
              class="btn ghost"
              aria-busy={session.signingOut}
              onClick={session.onSignOut}
            >
              {session.signingOut ? CORE.signingOut : CORE.signOut}
            </button>
          )}
        </div>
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
