import { useEffect, useRef, useState } from 'preact/hooks';
import type { ApiError } from '../lib/api.ts';
import { errorText, requestCode, verifyCode } from '../lib/auth.ts';
import { DEFAULT_WAIT_S, formatClock } from '../lib/countdown.ts';
import { checkCode, checkEmail, MSG } from '../lib/validate.ts';
import { TopBar } from '../ui/top-bar.tsx';
import { useCountdown } from '../ui/use-countdown.ts';

/** Shared state of one form: the message shown, whether it blames the field, and the busy flag. */
function useFormState() {
  const [error, setError] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const fail = (message: string, field = false) => {
    setError(message);
    setInvalid(field);
  };
  return { error, invalid, busy, setBusy, fail, clear: () => fail('') };
}

function useFocus<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => ref.current?.focus(), []);
  return ref;
}

interface SubmitProps {
  busy: boolean;
  /** Seconds left of a 429 lock; the button says how long and ignores clicks meanwhile. */
  wait: number;
  busyLabel: string;
  label: string;
}

/** aria-disabled (not disabled) keeps focus on the button while it is busy or locked. */
function Submit({ busy, wait, busyLabel, label }: SubmitProps) {
  return (
    <button type="submit" class="btn block" aria-disabled={busy || wait > 0} aria-busy={busy}>
      {busy ? busyLabel : wait > 0 ? `حاول بعد ${formatClock(wait)}` : label}
    </button>
  );
}

function EmailStep({ initial, onSent }: { initial: string; onSent: (email: string) => void }) {
  const [value, setValue] = useState(initial);
  const form = useFormState();
  const [wait, startWait] = useCountdown();
  const input = useFocus<HTMLInputElement>();

  const submit = async (e: Event) => {
    e.preventDefault();
    if (form.busy || wait > 0) return;
    const checked = checkEmail(value);
    if (!checked.ok) return form.fail(checked.message, true);
    form.clear();
    form.setBusy(true);
    const res = await requestCode(checked.value);
    form.setBusy(false);
    if (res.ok) return onSent(checked.value);
    if (res.error.kind === 'limited') startWait(res.error.retryAfter);
    if (res.error.kind === 'invalid') return form.fail(MSG.emailInvalid, true);
    form.fail(errorText(res.error));
  };

  return (
    <form onSubmit={submit} noValidate>
      <div class="field">
        <label for="email">البريد الإلكتروني للعمل</label>
        <input
          ref={input}
          id="email"
          class="input"
          type="email"
          dir="ltr"
          autocomplete="email"
          inputMode="email"
          spellcheck={false}
          required
          value={value}
          aria-invalid={form.invalid}
          aria-describedby="email-msg"
          onInput={(e) => setValue(e.currentTarget.value)}
        />
      </div>
      <p id="email-msg" class="msg err" role="alert">
        {form.error}
      </p>
      <Submit busy={form.busy} wait={wait} busyLabel="جارٍ الإرسال…" label="إرسال رمز الدخول" />
    </form>
  );
}

interface CodeStepProps {
  email: string;
  onBack: () => void;
  onSignedIn: () => void;
}

/** Verify and resend for the code step; each 429 starts its own countdown from Retry-After. */
function useCodeActions(email: string, onSignedIn: () => void) {
  const form = useFormState();
  const [info, setInfo] = useState('');
  const [lock, startLock] = useCountdown();
  const [resendWait, startResend] = useCountdown();
  useEffect(() => startResend(DEFAULT_WAIT_S), [startResend]);

  const onError = (error: ApiError, start: (s: number) => void) => {
    if (error.kind === 'limited') start(error.retryAfter);
    setInfo('');
    form.fail(errorText(error), error.kind === 'unauthorized' || error.kind === 'invalid');
  };
  const verify = async (raw: string) => {
    if (form.busy || lock > 0) return;
    const checked = checkCode(raw);
    if (!checked.ok) return form.fail(checked.message, true);
    form.clear();
    form.setBusy(true);
    const res = await verifyCode(email, checked.value);
    form.setBusy(false);
    if (res.ok) return onSignedIn();
    onError(res.error, startLock);
  };
  const resend = async () => {
    if (form.busy || resendWait > 0) return;
    form.setBusy(true);
    const res = await requestCode(email);
    form.setBusy(false);
    if (!res.ok) return onError(res.error, startResend);
    form.clear();
    setInfo('أرسلنا رمزًا جديدًا. استخدم أحدث رمز وصلك.');
    startResend(DEFAULT_WAIT_S);
  };
  return { form, info, lock, resendWait, verify, resend };
}

interface CodeLinksProps {
  onBack: () => void;
  onResend: () => void;
  locked: boolean;
  children: string;
}

/** "Change email" and "resend code" under the code form. */
function CodeLinks({ onBack, onResend, locked, children }: CodeLinksProps) {
  return (
    <div class="spread">
      <button type="button" class="btn link" onClick={onBack}>
        تغيير البريد
      </button>
      <button type="button" class="btn link" aria-disabled={locked} onClick={onResend}>
        {children}
      </button>
    </div>
  );
}

function CodeStep({ email, onBack, onSignedIn }: CodeStepProps) {
  const [value, setValue] = useState('');
  const { form, info, lock, resendWait, verify, resend } = useCodeActions(email, onSignedIn);
  const input = useFocus<HTMLInputElement>();
  const submit = (e: Event) => {
    e.preventDefault();
    void verify(value).then(() => input.current?.focus());
  };

  return (
    <form onSubmit={submit} noValidate>
      <p id="code-hint" class="msg info">
        إذا كان <bdi class="en">{email}</bdi> مسجّلًا لدينا فسيصله رمز من 6 أرقام صالح لمدة 10 دقائق.
      </p>
      <div class="field">
        <label for="code">رمز الدخول</label>
        <input
          ref={input}
          id="code"
          class="input code"
          dir="ltr"
          inputMode="numeric"
          autocomplete="one-time-code"
          maxLength={6}
          pattern="[0-9]{6}"
          required
          value={value}
          aria-invalid={form.invalid}
          aria-describedby="code-hint code-msg code-info"
          onInput={(e) => setValue(e.currentTarget.value)}
        />
      </div>
      <p id="code-msg" class="msg err" role="alert">
        {form.error}
      </p>
      <p id="code-info" class="msg ok" role="status">
        {info}
      </p>
      <Submit busy={form.busy} wait={lock} busyLabel="جارٍ التحقق…" label="دخول" />
      <CodeLinks onBack={onBack} onResend={resend} locked={form.busy || resendWait > 0}>
        {resendWait > 0 ? `إعادة الإرسال بعد ${formatClock(resendWait)}` : 'إعادة إرسال الرمز'}
      </CodeLinks>
    </form>
  );
}

/** FR-01 sign-in: email → 6-digit code. `notice` explains why we are here (e.g. session ended). */
export function SignIn({ notice, onSignedIn }: { notice: string; onSignedIn: () => void }) {
  const [email, setEmail] = useState('');
  const [step, setStep] = useState<'email' | 'code'>('email');
  return (
    <>
      <TopBar />
      <main id="main">
        <div class="wrap">
          <section class="card narrow" aria-labelledby="signin-title">
            <h2 id="signin-title">تسجيل الدخول</h2>
            <p class="lede">
              {step === 'email'
                ? 'أدخل بريدك الإلكتروني للعمل وسنرسل إليك رمز دخول.'
                : 'أدخل الرمز المرسل إلى بريدك.'}
            </p>
            <p class="msg info" role="status">
              {step === 'email' ? notice : ''}
            </p>
            {step === 'email' ? (
              <EmailStep
                initial={email}
                onSent={(sent) => {
                  setEmail(sent);
                  setStep('code');
                }}
              />
            ) : (
              <CodeStep email={email} onBack={() => setStep('email')} onSignedIn={onSignedIn} />
            )}
          </section>
        </div>
      </main>
    </>
  );
}
