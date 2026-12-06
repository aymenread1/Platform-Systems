import type {
  PlacementPublicQuestion,
  PlacementResult,
  PlacementStatus,
  PlacementView,
} from '@beh/shared';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { PLACEMENT as T } from '../i18n/placement.ts';
import { errorText } from '../lib/auth.ts';
import { fill } from '../lib/i18n.ts';
import {
  answeredCount,
  back,
  choose,
  formatDate,
  LEVEL_TEXT,
  loadPlacement,
  type Sheet,
  sendPlacement,
  startSheet,
  submitError,
  toPayload,
} from '../lib/placement.ts';
import { canSpeak, speak } from '../lib/speech.ts';
import '../styles/placement.css';

type State =
  | { phase: 'loading' }
  | { phase: 'error'; text: string }
  | { phase: 'ready'; view: PlacementView; notice: string }
  | { phase: 'test'; view: PlacementView; sheet: Sheet }
  | { phase: 'done'; result: PlacementResult; official: boolean };

/** Each step appears after a user action: focus its heading so keyboard and screen-reader users
 * land on the new content. */
function useFocusOnChange(dep: unknown) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => ref.current?.focus(), [dep]);
  return ref;
}

function ResultLine({ r, label }: { r: PlacementResult; label: string }) {
  return (
    <p class="pl-line">
      {label}: <strong class="en">{r.level}</strong> <span class="en">({r.score}%)</span> ·{' '}
      {formatDate(r.at)}
    </p>
  );
}

interface StatusProps {
  status: PlacementStatus;
  count: number;
  onStart: () => void;
}

function StatusCard({ status, count, onStart }: StatusProps) {
  const { official, latest } = status;
  if (!official || !latest) {
    return (
      <div class="card">
        <p class="lede">{fill(T.intro, { count })}</p>
        <button type="button" class="btn" onClick={onStart}>
          {T.start}
        </button>
      </div>
    );
  }
  return (
    <div class="card hl">
      <h3>
        {T.yourLevel} <span class="en">{latest.level}</span>
      </h3>
      <p>{LEVEL_TEXT[latest.level]}</p>
      <ResultLine r={official} label={T.official} />
      {latest.id !== official.id && <ResultLine r={latest} label={T.latest} />}
      {status.canAttempt && count > 0 ? (
        <button type="button" class="btn ghost" onClick={onStart}>
          {T.retake}
        </button>
      ) : (
        <p class="note">
          {fill(T.retakeNote, { date: formatDate(status.nextAttemptAt ?? latest.at) })}
        </p>
      )}
    </div>
  );
}

interface StepProps {
  q: PlacementPublicQuestion;
  index: number;
  total: number;
  chosen: number | null;
  onChoose: (option: number) => void;
  onBack: () => void;
}

function QuestionStep({ q, index, total, chosen, onChoose, onBack }: StepProps) {
  const heading = useFocusOnChange(index);
  const listen = q.listen;
  return (
    <div class="card">
      <div class="pl-progress">
        <h3 ref={heading} tabIndex={-1} id="pl-q-title">
          {fill(T.questionOf, { n: index + 1, total })}
        </h3>
        <progress max={total} value={index} aria-label={T.progress} />
      </div>
      {listen && canSpeak(window) && (
        <div class="pl-listen">
          <button type="button" class="btn ghost" onClick={() => speak(window, listen)}>
            {T.listenClip}
          </button>
          <span class="note">{T.listenThenAnswer}</span>
        </div>
      )}
      <fieldset class="pl-options" aria-describedby="pl-q-title">
        <legend class="en pl-question" lang="en">
          {q.text}
        </legend>
        {q.options.map((o, j) => (
          <button
            type="button"
            // by position: two options may share a text
            key={j}
            class="opt en"
            lang="en"
            aria-pressed={chosen === j}
            onClick={() => onChoose(j)}
          >
            {o}
          </button>
        ))}
      </fieldset>
      {index > 0 && (
        <button type="button" class="btn link" onClick={onBack}>
          {T.previous}
        </button>
      )}
    </div>
  );
}

interface ReviewProps {
  sheet: Sheet;
  ready: boolean;
  sending: boolean;
  error: string;
  onSubmit: () => void;
  onBack: () => void;
}

function Review({ sheet, ready, sending, error, onSubmit, onBack }: ReviewProps) {
  const heading = useFocusOnChange('review');
  return (
    <div class="card">
      <h3 ref={heading} tabIndex={-1}>
        {T.review}
      </h3>
      <p>{fill(T.reviewText, { answered: answeredCount(sheet), total: sheet.answers.length })}</p>
      <p class="msg err" role="alert">
        {error}
      </p>
      <div class="pl-actions">
        <button type="button" class="btn" aria-busy={sending} disabled={!ready} onClick={onSubmit}>
          {sending ? T.sending : T.send}
        </button>
        <button type="button" class="btn ghost" onClick={onBack}>
          {T.previous}
        </button>
      </div>
    </div>
  );
}

function Done({ result, official }: { result: PlacementResult; official: boolean }) {
  const heading = useFocusOnChange('done');
  return (
    <div class="card hl">
      <h3 ref={heading} tabIndex={-1}>
        {T.yourResult} <span class="en">{result.level}</span>{' '}
        <span class="en">({result.score}%)</span>
      </h3>
      <p>{LEVEL_TEXT[result.level]}</p>
      {official && <p class="note">{T.officialNote}</p>}
      <a class="btn" href="#/units">
        {T.startUnits}
      </a>
    </div>
  );
}

interface TestProps {
  s: Extract<State, { phase: 'test' }>;
  onDone: (st: State) => void;
  reload: (notice: string) => void;
}

function Test({ s, onDone, reload }: TestProps) {
  const [sheet, setSheet] = useState(s.sheet);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const questions = s.view.questions;
  const payload = toPayload(questions, sheet);

  const submit = async () => {
    if (sending || !payload) return;
    setSending(true);
    setError('');
    const res = await sendPlacement(payload);
    setSending(false);
    if (res.ok) return onDone({ phase: 'done', result: res.value, official: res.value.official });
    if (res.error.kind === 'unauthorized') return;
    const e = submitError(res.error);
    if (e.reload) return reload(e.text);
    setError(e.text);
  };

  const q = questions[sheet.index];
  if (!q) {
    const props = { sheet, ready: payload !== null, sending, error, onSubmit: submit };
    return <Review {...props} onBack={() => setSheet(back(sheet))} />;
  }
  return (
    <QuestionStep
      q={q}
      index={sheet.index}
      total={questions.length}
      chosen={sheet.answers[sheet.index] ?? null}
      onChoose={(o) => setSheet(choose(sheet, o))}
      onBack={() => setSheet(back(sheet))}
    />
  );
}

function Ready({
  view,
  notice,
  onStart,
}: {
  view: PlacementView;
  notice: string;
  onStart: () => void;
}) {
  if (view.questions.length === 0 && view.status.attempts === 0) {
    return <p class="status">{T.noQuestions}</p>;
  }
  return (
    <>
      {notice && (
        <p class="status" role="status">
          {notice}
        </p>
      )}
      <StatusCard status={view.status} count={view.questions.length} onStart={onStart} />
    </>
  );
}

/** FR-08: the placement test — status, one question at a time, review, server-graded result. */
export function Placement() {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const load = useCallback(async (notice = '') => {
    setState({ phase: 'loading' });
    const res = await loadPlacement();
    if (res.ok) return setState({ phase: 'ready', view: res.value, notice });
    if (res.error.kind !== 'unauthorized') setState({ phase: 'error', text: errorText(res.error) });
  }, []);
  useEffect(() => void load(), [load]);

  if (state.phase === 'loading') {
    return (
      <p class="status" role="status" aria-live="polite">
        {T.loading}
      </p>
    );
  }
  if (state.phase === 'error') {
    return (
      <div class="card">
        <p class="status error" role="alert">
          {state.text}
        </p>
        <button type="button" class="btn" onClick={() => void load()}>
          {T.retry}
        </button>
      </div>
    );
  }
  if (state.phase === 'done') return <Done result={state.result} official={state.official} />;
  if (state.phase === 'test')
    return <Test s={state} onDone={setState} reload={(n) => void load(n)} />;
  const { view, notice } = state;
  const start = () => {
    const sheet = startSheet(view.questions.length, crypto.randomUUID());
    setState({ phase: 'test', view, sheet });
  };
  return <Ready view={view} notice={notice} onStart={start} />;
}
