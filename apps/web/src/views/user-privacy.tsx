import type { User } from '@beh/shared';
import { useEffect, useRef, useState } from 'preact/hooks';
import { USER_PRIVACY as T } from '../i18n/user-privacy.ts';
import {
  confirmMatches,
  eraseErrorText,
  eraseUser,
  exportName,
  exportPath,
} from '../lib/data-requests.ts';
import { fill } from '../lib/i18n.ts';
import { DownloadButton } from '../ui/download-button.tsx';

interface EraseProps {
  user: User;
  onClose: () => void;
  onErased: (text: string) => void;
}

/** The field where the admin types the trainee's email to confirm the erasure. */
function ConfirmField(p: {
  id: string;
  email: string;
  value: string;
  onInput: (v: string) => void;
}) {
  return (
    <div class="field">
      <label for={p.id}>
        {T.confirmLabel}{' '}
        <bdi class="en" dir="ltr">
          {p.email}
        </bdi>
      </label>
      <input
        id={p.id}
        class="input"
        type="text"
        dir="ltr"
        autocomplete="off"
        spellcheck={false}
        maxLength={254}
        value={p.value}
        aria-describedby={`${p.id}-err`}
        onInput={(e) => p.onInput(e.currentTarget.value)}
      />
    </div>
  );
}

/**
 * FR-23: the erasure dialog (modal, Esc closes it). It says what happens, that it cannot be
 * undone and that the certificate stays; the button works only once the trainee's email is typed.
 */
function EraseDialog(p: EraseProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const [typed, setTyped] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const id = `er-${p.user.id}`;
  const ok = confirmMatches(typed, p.user.email);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  const send = async (e: Event) => {
    e.preventDefault();
    if (busy) return;
    if (!ok) return setError(T.typeEmail);
    setBusy(true);
    const res = await eraseUser(p.user.id, typed);
    setBusy(false);
    if (res.ok) return p.onErased(fill(T.erased, { name: p.user.fullName }));
    if (res.error.kind !== 'unauthorized') setError(eraseErrorText(res.error));
  };
  return (
    <dialog ref={ref} class="card erase" aria-labelledby={`${id}-t`} onClose={p.onClose}>
      <form onSubmit={(e) => void send(e)} noValidate>
        <h3 id={`${id}-t`}>{fill(T.title, { name: p.user.fullName })}</h3>
        <p class="msg err">{T.final}</p>
        <ul>
          <li>{T.effect1}</li>
          <li>{T.effect2}</li>
          <li>{T.effect3}</li>
          <li>{T.effect4}</li>
          <li>{T.effect5}</li>
        </ul>
        <ConfirmField id={id} email={p.user.email} value={typed} onInput={setTyped} />
        <p class="msg err" id={`${id}-err`} role="alert">
          {error}
        </p>
        <div class="row">
          <button type="submit" class="btn danger" aria-disabled={!ok || busy} aria-busy={busy}>
            {T.eraseNow}
          </button>
          <button type="button" class="btn ghost" onClick={() => ref.current?.close()}>
            {T.cancel}
          </button>
        </div>
      </form>
    </dialog>
  );
}

/** FR-23 (bank_admin): export a user's data; erase a trainee (the dialog above). */
export function UserPrivacy(p: { user: User; onErased: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const u = p.user;
  return (
    <>
      <DownloadButton
        path={exportPath(u.id)}
        label={T.exportLabel}
        fallbackName={exportName(u.id)}
        ariaLabel={fill(T.exportAria, { name: u.fullName })}
        ghost
      />
      {u.role === 'trainee' && (
        <button
          type="button"
          class="btn ghost danger"
          aria-haspopup="dialog"
          aria-label={fill(T.title, { name: u.fullName })}
          onClick={() => setOpen(true)}
        >
          {T.erase}
        </button>
      )}
      {open && (
        <EraseDialog
          user={u}
          onClose={() => setOpen(false)}
          onErased={(text) => {
            setOpen(false);
            p.onErased(text);
          }}
        />
      )}
    </>
  );
}
