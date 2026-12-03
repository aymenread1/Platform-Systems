import type { ScenarioDetail, ScenarioResult, ScenarioSubmit } from '@beh/shared';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { SIM_UI } from '../i18n/simulator.ts';
import { errorText } from '../lib/auth.ts';
import {
  checkStep,
  loadScenario,
  openRun,
  type Play as PlayState,
  record,
  sendRun,
  simError,
  startPlay,
  stepIndex,
  submitBody,
} from '../lib/scenarios.ts';
import { Score } from './simulator-score.tsx';
import { Answered, Pick, type Step } from './simulator-steps.tsx';

type Reload = (notice: string) => void;

/**
 * useRun: a run on the server and its calls: open the run, check each step (the server freezes the pick
 * before answering), then submit the run once every step is checked.
 */
function useRun(scenarioId: string, reload: Reload) {
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  const [play, setPlay] = useState<PlayState | null>(null);
  const [error, setError] = useState('');
  const fail = useCallback((e: Parameters<typeof simError>[0]) => {
    if (e.kind === 'unauthorized') return;
    const out = simError(e);
    if (out.reload) return reloadRef.current(out.text);
    setError(out.text);
  }, []);
  const open = useCallback(async () => {
    setError('');
    const res = await openRun(scenarioId);
    if (res.ok) return setPlay(startPlay(res.value, crypto.randomUUID()));
    fail(res.error);
  }, [scenarioId, fail]);
  useEffect(() => void open(), [open]);
  return { play, setPlay, error, setError, fail, open };
}

/** usePlay: the open run (useRun), the steps shown, and the pick, submit and retry calls. */
function usePlay(scenarioId: string, reload: Reload) {
  const { play, setPlay, error, setError, fail, open } = useRun(scenarioId, reload);
  const [shown, setShown] = useState(1);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<ScenarioSubmit | null>(null);
  const [result, setResult] = useState<ScenarioResult | null>(null);

  const submit = async (body: ScenarioSubmit) => {
    setPending(body);
    const res = await sendRun(scenarioId, body);
    setBusy(false);
    if (res.ok) return setResult(res.value);
    fail(res.error);
  };
  const pick = async (optionId: string) => {
    if (busy || !play) return;
    setBusy(true);
    setError('');
    const step = play.run.steps[stepIndex(play)] as Step;
    const res = await checkStep(scenarioId, play.run.runId, step.id, optionId);
    if (!res.ok) {
      setBusy(false);
      return fail(res.error);
    }
    const next = record(play, res.value);
    setPlay(next);
    const body = submitBody(next);
    if (body) return submit(body);
    setBusy(false);
  };
  const retry = () => {
    if (!pending || busy) return;
    setBusy(true);
    setError('');
    void submit(pending);
  };
  return { play, open, shown, setShown, busy, error, pending, result, pick, retry };
}

function Starting({ error, onRetry }: { error: string; onRetry: () => void }) {
  if (!error) {
    return (
      <p class="status" role="status" aria-live="polite">
        {SIM_UI.starting}
      </p>
    );
  }
  return (
    <>
      <p class="status error" role="alert">
        {error}
      </p>
      <button type="button" class="btn" onClick={onRetry}>
        {SIM_UI.retry}
      </button>
    </>
  );
}

/** The customer's lines shown so far, each with the trainee's answered pick. */
function Transcript(p: { play: PlayState; shown: number; focusLast: boolean }) {
  const feedback = p.play.feedback;
  return (
    <div class="chat">
      {p.play.run.steps.slice(0, p.shown).map((st, k) => (
        <div key={st.id}>
          <div class="bubble cust" lang="en">
            <small>CUSTOMER</small>
            {st.prompt}
          </div>
          {feedback[k] && (
            <Answered step={st} fb={feedback[k]} focus={p.focusLast && k === feedback.length - 1} />
          )}
        </div>
      ))}
    </div>
  );
}

/** A sent run not yet scored: «resend» after an error, else the scoring status. */
function Scoring(p: { error: string; busy: boolean; onRetry: () => void }) {
  if (p.error) {
    return (
      <button type="button" class="btn" disabled={p.busy} onClick={p.onRetry}>
        {SIM_UI.resend}
      </button>
    );
  }
  return (
    <p class="status" role="status">
      {SIM_UI.scoring}
    </p>
  );
}

function Play({
  scenarioId,
  reload,
  onClose,
}: {
  scenarioId: string;
  reload: Reload;
  onClose: () => void;
}) {
  const p = usePlay(scenarioId, reload);
  if (!p.play) return <Starting error={p.error} onRetry={() => void p.open()} />;
  const steps = p.play.run.steps;
  const feedback = p.play.feedback;
  const current = steps[p.shown - 1];
  const waiting = current && feedback.length < p.shown;
  const canNext = feedback.length === p.shown && p.shown < steps.length;
  return (
    <div class="card">
      <Transcript play={p.play} shown={p.shown} focusLast={!p.pending} />
      {waiting && (
        <Pick step={current} focus={p.shown > 1} busy={p.busy} onPick={(id) => void p.pick(id)} />
      )}
      {canNext && (
        <button type="button" class="btn" onClick={() => p.setShown(p.shown + 1)}>
          {SIM_UI.nextStep}
        </button>
      )}
      <p class="msg err" role="alert">
        {p.error}
      </p>
      {p.pending && !p.result && <Scoring error={p.error} busy={p.busy} onRetry={p.retry} />}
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
        <span aria-hidden="true">{SIM_UI.backArrow}</span> {SIM_UI.allScenarios}
      </button>
      {state.phase === 'loading' && (
        <p class="status" role="status" aria-live="polite">
          {SIM_UI.loadingOne}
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
            scenarioId={state.detail.id}
            reload={(n) => void load(n)}
            onClose={onClose}
          />
        </>
      )}
    </>
  );
}
