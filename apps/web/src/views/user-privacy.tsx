import type { User } from '@beh/shared';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  confirmMatches,
  eraseErrorText,
  eraseUser,
  exportName,
  exportPath,
} from '../lib/data-requests.ts';
import { DownloadButton } from '../ui/download-button.tsx';

interface EraseProps {
  user: User;
  onClose: () => void;
  onErased: (text: string) => void;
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
    if (!ok) return setError('اكتب البريد الإلكتروني للمتدرّب كما هو تمامًا للتأكيد.');
    setBusy(true);
    const res = await eraseUser(p.user.id, typed);
    setBusy(false);
    if (res.ok) return p.onErased(`حُذفت بيانات ${p.user.fullName} وأُخفيت هويته نهائيًا.`);
    if (res.error.kind !== 'unauthorized') setError(eraseErrorText(res.error));
  };
  return (
    <dialog ref={ref} class="card erase" aria-labelledby={`${id}-t`} onClose={p.onClose}>
      <form onSubmit={(e) => void send(e)} noValidate>
        <h3 id={`${id}-t`}>حذف بيانات {p.user.fullName} وإخفاء هويته</h3>
        <p class="msg err">هذا الإجراء نهائي ولا يمكن التراجع عنه.</p>
        <ul>
          <li>
            يُستبدل الاسم والبريد ويُحذف الرقم الوظيفي، ويُعطَّل الحساب وتنتهي جلساته، ويتحرر مقعده.
          </li>
          <li>تُحذف بطاقات المفردات والمحاولات غير المكتملة وإقرار الخصوصية ورموز الدخول.</li>
          <li>تبقى نتائج الاختبارات في الأرقام الإجمالية دون ما يدل على صاحبها.</li>
          <li>تبقى الشهادة الصادرة (إن وُجدت) باسمه الأصلي، وتبقى صفحة التحقق منها تعمل.</li>
          <li>إن طلب المتدرّب نسخة من بياناته فصدّرها قبل الحذف.</li>
        </ul>
        <div class="field">
          <label for={id}>
            للتأكيد اكتب البريد الإلكتروني للمتدرّب:{' '}
            <bdi class="en" dir="ltr">
              {p.user.email}
            </bdi>
          </label>
          <input
            id={id}
            class="input"
            type="text"
            dir="ltr"
            autocomplete="off"
            spellcheck={false}
            maxLength={254}
            value={typed}
            aria-describedby={`${id}-err`}
            onInput={(e) => setTyped(e.currentTarget.value)}
          />
        </div>
        <p class="msg err" id={`${id}-err`} role="alert">
          {error}
        </p>
        <div class="row">
          <button type="submit" class="btn danger" aria-disabled={!ok || busy} aria-busy={busy}>
            حذف نهائي
          </button>
          <button type="button" class="btn ghost" onClick={() => ref.current?.close()}>
            إلغاء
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
        label="تصدير البيانات"
        fallbackName={exportName(u.id)}
        ariaLabel={`تصدير بيانات ${u.fullName}`}
        ghost
      />
      {u.role === 'trainee' && (
        <button
          type="button"
          class="btn ghost danger"
          aria-haspopup="dialog"
          aria-label={`حذف بيانات ${u.fullName} وإخفاء هويته`}
          onClick={() => setOpen(true)}
        >
          حذف/إخفاء الهوية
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
