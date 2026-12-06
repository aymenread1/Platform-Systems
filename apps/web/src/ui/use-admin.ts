import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { Outcome } from '../lib/auth.ts';
import { adminErrorText, type Checked, type FieldErrors } from '../lib/form.ts';

/**
 * One admin form: check with the shared schema, send, and show either field errors or the
 * server's message. `seq` counts submits so the error summary takes focus each time.
 */
export function useSubmit() {
  const [errors, setErrors] = useState<FieldErrors>({});
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [seq, setSeq] = useState(0);
  const run = async <T, R>(checked: Checked<T>, send: (v: T) => Promise<Outcome<R>>) => {
    if (busy) return null;
    setSeq((n) => n + 1);
    if (!checked.ok) {
      setMessage('');
      setErrors(checked.errors);
      return null;
    }
    setErrors({});
    setMessage('');
    setBusy(true);
    const res = await send(checked.value);
    setBusy(false);
    if (res.ok) return res.value;
    if (res.error.kind !== 'unauthorized') setMessage(adminErrorText(res.error));
    return null;
  };
  const reset = () => {
    setErrors({});
    setMessage('');
  };
  return { errors, message, busy, seq, run, reset, fail: setMessage };
}

/** Loads with `load` on mount and on `reload()`; an older answer never replaces a newer one. */
export function useLoad<T>(load: () => Promise<Outcome<T>>) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const seq = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++seq.current;
    const res = await load();
    if (mine !== seq.current) return;
    if (res.ok) {
      setError('');
      setData(res.value);
    } else if (res.error.kind !== 'unauthorized') {
      setError(adminErrorText(res.error));
    }
  }, [load]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { data, error, reload };
}
