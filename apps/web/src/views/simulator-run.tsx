import type { ScenarioDetail, ScenarioResult, ScenarioSubmit, StepResult } from '@beh/shared';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { errorText } from '../lib/auth.ts';
import { canSpeak, speak } from '../lib/placement.ts';
import {
  checkStep,
  finalPayload,
  GRADE_CLASS,
  GRADE_TEXT,
  loadScenario,
  type Run,
  record,
  sendRun,
  simError,
  startRun,
} from '../lib/scenarios.ts';
import { Score } from './simulator-score.tsx';

type Step = ScenarioDetail['steps'][number];
type Reload = (notice: string) => void;

function Answered({ step, fb, focus }: { step: Step; fb: StepResult; focus: boolean }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (focus) ref.current?.focus();
  }, [focus]);
  const text = step.options.find((o) => o.id === fb.optionId)?.text;
  return (
    <>
      <div class="bubble you" lang="en">
        <small>YOU</small>
        {text}
      </div>
      <p ref={ref} tabIndex={-1} class={`fb ${GRADE_CLASS[fb.grade]}`}>
        <b>{GRADE_TEXT[fb.grade]}:</b> {fb.feedback_ar}
      </p>
    </>
  );
}

interface PickProps {
  step: Step;
  /** Move focus to the first option (after «الخطوة التالية»; the first step keeps the title's). */
  focus: boolean;
  busy: boolean;
  onPick: (optionId: string) => void;
}

function Pick({ step, focus, busy, onPick }: PickProps) {
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focus) first.current?.focus();
  }, [focus, step.id]);
  return (
    <>
      {canSpeak(window) && (
        <div class="sim-listen">
          <button
            type="button"
            class="say"
            aria-label="استمع للعميل"
            onClick={() => speak(window, step.prompt)}
          >
            <span aria-hidden="true">▶</span>
          </button>
          <span class="note">استمع للعميل</span>
        </div>
      )}
      <fieldset class="pl-options">
        <legend class="sim-pick">اختر ردك:</legend>
        {step.options.map((o, j) => (
          <button
            type="button"
            key={o.id}
            ref={j === 0 ? first : undefined}
            class="opt en"
            lang="en"
            disabled={busy}
            onClick={() => onPick(o.id)}
          >
            {o.text}
          </button>
        ))}
      </fieldset>
    </>
  );
}

/** The run's state and its two server calls: a check per step, then the graded submission. */
function usePlay(detail: ScenarioDetail, reload: Reload) {
  const [run, setRun] = useState<Run>(() => startRun(crypto.randomUUID()));
  const [shown, setShown] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<ScenarioSubmit | null>(null);
  const [result, setResult] = useState<ScenarioResult | null>(null);

  const fail = (e: Parameters<typeof simError>[0]) => {
    if (e.kind === 'unauthorized') return;
    const out = simError(e);
    if (out.reload) return reload(out.text);
    setError(out.text);
  };
  const submit = async (body: ScenarioSubmit) => {
    setPending(body);
    const res = await sendRun(detail.id, body);
    setBusy(false);
    if (res.ok) return setResult(res.value);
    fail(res.error);
  };
  const pick = async (optionId: string) => {
    if (busy) return;
    setBusy(true);
    setError('');
    const last = finalPayload(detail, run, optionId);
    if (last) return submit(last);
    const step = detail.steps[run.feedback.length] as Step;
    const res = await checkStep(detail.id, step.id, { version: step.version, optionId });
    setBusy(false);
    if (res.ok) return setRun(record(run, step, res.value));
    fail(res.error);
  };
  const retry = () => {
    if (!pending || busy) return;
    setBusy(true);
    setError('');
    void submit(pending);
  };
  return { run, shown, setShown, busy, error, pending, result, pick, retry };
}

function Play({
  detail,
  reload,
  onClose,
}: {
  detail: ScenarioDetail;
  reload: Reload;
  onClose: () => void;
}) {
  const p = usePlay(detail, reload);
  const feedback = p.result ? p.result.steps : p.run.feedback;
  const visible = detail.steps.slice(0, p.shown);
  const current = detail.steps[p.shown - 1];
  const waiting = current && feedback.length < p.shown && !p.pending;
  const canNext = !p.result && feedback.length === p.shown && p.shown < detail.steps.length;
  return (
    <div class="card">
      <div class="chat">
        {visible.map((st, k) => (
          <div key={st.id}>
            <div class="bubble cust" lang="en">
              <small>CUSTOMER</small>
              {st.prompt}
            </div>
            {feedback[k] && (
              <Answered step={st} fb={feedback[k]} focus={!p.result && k === feedback.length - 1} />
            )}
          </div>
        ))}
      </div>
      {waiting && (
        <Pick step={current} focus={p.shown > 1} busy={p.busy} onPick={(id) => void p.pick(id)} />
      )}
      {canNext && (
        <button type="button" class="btn" onClick={() => p.setShown(p.shown + 1)}>
          الخطوة التالية
        </button>
      )}
      <p class="msg err" role="alert">
        {p.error}
      </p>
      {p.pending && !p.result && p.error && (
        <button type="button" class="btn" disabled={p.busy} onClick={p.retry}>
          إعادة الإرسال
        </button>
      )}
      {p.pending && !p.result && !p.error && (
        <p class="status" role="status">
          جارٍ احتساب النتيجة…
        </p>
      )}
      {p.result && <Score result={p.result} onAgain={() => reload('')} onClose={onClose} />}
    </div>
  );
}

type State =
  | { phase: 'loading' }
  | { phase: 'error'; text: string }
  | { phase: 'ready'; detail: ScenarioDetail; notice: string; round: number };

function Header({ detail, notice }: { detail: ScenarioDetail; notice: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <>
      <h3 ref={heading} tabIndex={-1} class="un-title">
        {detail.title_ar} <span class="pill p-lav en">{detail.level}</span>
      </h3>
      <p class="lede en un-sub" lang="en">
        {detail.title_en}
      </p>
      {notice && (
        <p class="status" role="status">
          {notice}
        </p>
      )}
    </>
  );
}

/** Loads the scenario; each reload (a replay, or after a 409) starts a new round. */
function useScenario(id: string) {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const load = useCallback(
    async (notice = '') => {
      const res = await loadScenario(id);
      if (res.ok) {
        return setState((s) => ({
          phase: 'ready',
          detail: res.value,
          notice,
          round: s.phase === 'ready' ? s.round + 1 : 0,
        }));
      }
      if (res.error.kind !== 'unauthorized') {
        setState({ phase: 'error', text: errorText(res.error) });
      }
    },
    [id],
  );
  useEffect(() => void load(), [load]);
  return { state, load };
}

/** FR-11: one scenario played step by step, with immediate feedback and the server's score. */
export function ScenarioRun({ id, onClose }: { id: string; onClose: () => void }) {
  const { state, load } = useScenario(id);
  return (
    <>
      <button type="button" class="btn ghost" onClick={onClose}>
        <span aria-hidden="true">→</span> كل المواقف
      </button>
      {state.phase === 'loading' && (
        <p class="status" role="status" aria-live="polite">
          جارٍ تحميل الموقف…
        </p>
      )}
      {state.phase === 'error' && (
        <p class="status error" role="alert">
          {state.text}
        </p>
      )}
      {state.phase === 'ready' && (
        <>
          <Header detail={state.detail} notice={state.notice} />
          <Play
            key={state.round}
            detail={state.detail}
            reload={(n) => void load(n)}
            onClose={onClose}
          />
        </>
      )}
    </>
  );
}
