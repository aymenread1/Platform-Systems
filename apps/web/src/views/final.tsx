import type { FinalAttempt, FinalResult, FinalView } from '@beh/shared';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { FINAL_UI } from '../i18n/final.ts';
import {
  blockedText,
  finalErrorText,
  formatDate,
  loadFinal,
  shownScore,
  startFinal,
} from '../lib/final.ts';
import { fill } from '../lib/i18n.ts';
import { LEVEL_TEXT } from '../lib/placement.ts';
import { CertificateCard } from './certificate-card.tsx';
import { FinalTest } from './final-test.tsx';
import '../styles/placement.css';
import '../styles/final.css';

type State =
  | { phase: 'loading' }
  | { phase: 'error'; text: string }
  | { phase: 'ready'; view: FinalView; notice: string }
  | { phase: 'test'; attempt: FinalAttempt }
  | { phase: 'done'; result: FinalResult };

function LastResult({ r }: { r: FinalResult }) {
  return (
    <p class="pl-line">
      {FINAL_UI.lastResult} <strong class="en">{r.level}</strong>{' '}
      <span class="en" dir="ltr">
        ({shownScore(r.score)})
      </span>{' '}
      · {formatDate(r.submittedAt)}
    </p>
  );
}

interface StatusProps {
  view: FinalView;
  notice: string;
  onStart: () => void;
  starting: boolean;
}

function Status({ view, notice, onStart, starting }: StatusProps) {
  const reason = blockedText(view);
  return (
    <div class="card">
      <p class="lede">{FINAL_UI.lede}</p>
      <ul class="fx-stats">
        <li>
          {FINAL_UI.unitsDone}{' '}
          <strong>
            {fill(FINAL_UI.ofTotal, { n: view.completedUnits, total: view.requiredUnits })}
          </strong>
        </li>
        <li>
          {FINAL_UI.attemptsLeft} <strong>{view.attemptsLeft}</strong>
        </li>
      </ul>
      {view.last && <LastResult r={view.last} />}
      <p class="msg err" role="status">
        {notice}
      </p>
      {reason ? (
        <p class="msg info">{reason}</p>
      ) : (
        <button
          type="button"
          class="btn"
          aria-busy={starting}
          disabled={starting}
          onClick={onStart}
        >
          {starting ? FINAL_UI.preparing : FINAL_UI.start}
        </button>
      )}
    </div>
  );
}

function Done({ result }: { result: FinalResult }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <>
      <div class={result.passed ? 'card hl' : 'card'}>
        <h3 ref={heading} tabIndex={-1}>
          {FINAL_UI.yourResult} <span class="en">{result.level}</span>{' '}
          <span class="en" dir="ltr">
            ({shownScore(result.score)})
          </span>
        </h3>
        <p>{LEVEL_TEXT[result.level]}</p>
        {result.passed ? <p>{FINAL_UI.passed}</p> : <p>{FINAL_UI.notPassed}</p>}
      </div>
      {result.certificate && <CertificateCard />}
    </>
  );
}

function Failed(p: { text: string; onRetry: () => void }) {
  return (
    <div class="card">
      <p class="status error" role="alert">
        {p.text}
      </p>
      <button type="button" class="btn" onClick={p.onRetry}>
        {FINAL_UI.retry}
      </button>
    </div>
  );
}

/** FR-18 / FR-19: eligibility, start, the timed attempt, the result and the certificate. */
export function Final() {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [starting, setStarting] = useState(false);
  const load = useCallback(async (notice = '') => {
    const res = await loadFinal();
    if (!res.ok) {
      if (res.error.kind !== 'unauthorized')
        setState({ phase: 'error', text: finalErrorText(res.error) });
      return;
    }
    const v = res.value;
    setState(v.open ? { phase: 'test', attempt: v.open } : { phase: 'ready', view: v, notice });
  }, []);
  useEffect(() => void load(), [load]);

  const start = async () => {
    setStarting(true);
    const res = await startFinal();
    setStarting(false);
    if (res.ok) return setState({ phase: 'test', attempt: res.value });
    if (res.error.kind !== 'unauthorized') void load(finalErrorText(res.error));
  };

  if (state.phase === 'loading') {
    return (
      <p class="status" role="status" aria-live="polite">
        {FINAL_UI.loading}
      </p>
    );
  }
  if (state.phase === 'error') return <Failed text={state.text} onRetry={() => void load()} />;
  if (state.phase === 'test') {
    const done = (result: FinalResult) => setState({ phase: 'done', result });
    return <FinalTest attempt={state.attempt} onDone={done} onClosed={(t) => void load(t)} />;
  }
  if (state.phase === 'done') return <Done result={state.result} />;
  const { view, notice } = state;
  return (
    <>
      <Status view={view} notice={notice} onStart={() => void start()} starting={starting} />
      {view.last?.certificate && <CertificateCard />}
    </>
  );
}
