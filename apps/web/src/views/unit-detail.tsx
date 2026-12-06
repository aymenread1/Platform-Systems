import type { QuizPublicQuestion, QuizResult, UnitDetail } from '@beh/shared';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { UNITS as T } from '../i18n/units.ts';
import { errorText } from '../lib/auth.ts';
import { DIR, fill, getLocale } from '../lib/i18n.ts';
import { canSpeak, speak } from '../lib/speech.ts';
import {
  type Answers,
  emptyAnswers,
  loadUnit,
  markOf,
  pick,
  quizError,
  quizPayload,
  resultText,
  sendQuiz,
  unitNumber,
} from '../lib/units.ts';

type State =
  | { phase: 'loading' }
  | { phase: 'error'; text: string }
  | { phase: 'ready'; unit: UnitDetail; notice: string };

function Phrases({ unit }: { unit: UnitDetail }) {
  const speech = canSpeak(window);
  return (
    <section class="card" aria-labelledby="un-phrases">
      <h3 id="un-phrases">{T.keyPhrases}</h3>
      <ul class="un-phrases">
        {unit.phrases.map((p) => (
          <li key={p.id} class="phrase">
            {speech && (
              <button
                type="button"
                class="say"
                aria-label={fill(T.listen, { text: p.en })}
                onClick={() => speak(window, p.en)}
              >
                <span aria-hidden="true">▶</span>
              </button>
            )}
            <div class="t">
              <span class="en" lang="en">
                {p.en}
              </span>
              <span class="ar">{p.ar}</span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The note after a graded option, in the interface language (inside an English button). */
function MarkNote({ mark }: { mark: 'right' | 'wrong' }) {
  const locale = getLocale();
  return (
    <span class="un-mark" lang={locale} dir={DIR[locale]}>
      {mark === 'right' ? T.markRight : T.markWrong}
    </span>
  );
}

interface QuestionProps {
  q: QuizPublicQuestion;
  index: number;
  chosen: number | null;
  correction: QuizResult['corrections'][number] | undefined;
  onPick: (option: number) => void;
}

function Question({ q, index, chosen, correction, onPick }: QuestionProps) {
  return (
    <fieldset class="pl-options un-q">
      <legend class="en pl-question" lang="en">
        {index + 1}. {q.text}
      </legend>
      {q.options.map((o, j) => {
        const mark = markOf(correction, j);
        return (
          <button
            type="button"
            key={j}
            class={`opt en ${mark === 'none' ? '' : mark}`}
            lang="en"
            aria-pressed={chosen === j}
            disabled={correction !== undefined}
            onClick={() => onPick(j)}
          >
            {o}
            {mark !== 'none' && <MarkNote mark={mark} />}
          </button>
        );
      })}
    </fieldset>
  );
}

function Feedback({ result, onRetry }: { result: QuizResult; onRetry: () => void }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => ref.current?.focus(), [result.id]);
  return (
    <div class="un-result">
      <p ref={ref} tabIndex={-1} class={`fb ${result.passed ? 'p-good' : 'p-warn'}`}>
        {resultText(result)}
      </p>
      {!result.passed && (
        <button type="button" class="btn ghost" onClick={onRetry}>
          {T.tryAgain}
        </button>
      )}
    </div>
  );
}

/** The quiz's error line and its send button (enabled once every question is answered). */
function SendBar(p: { error: string; sending: boolean; ready: boolean; onSend: () => void }) {
  return (
    <>
      <p class="msg err" role="alert">
        {p.error}
      </p>
      <button
        type="button"
        class="btn"
        aria-busy={p.sending}
        disabled={!p.ready}
        onClick={p.onSend}
      >
        {p.sending ? T.sending : T.send}
      </button>
    </>
  );
}

function Quiz({ unit, reload }: { unit: UnitDetail; reload: (notice: string) => void }) {
  const qs = unit.questions;
  const [answers, setAnswers] = useState<Answers>(emptyAnswers(qs.length));
  const [idemKey, setIdemKey] = useState(() => crypto.randomUUID());
  const [result, setResult] = useState<QuizResult | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const payload = quizPayload(qs, answers, idemKey);

  const submit = async () => {
    if (sending || !payload) return;
    setSending(true);
    setError('');
    const res = await sendQuiz(unit.id, payload);
    setSending(false);
    if (res.ok) return setResult(res.value);
    if (res.error.kind === 'unauthorized') return;
    const e = quizError(res.error);
    if (e.reload) return reload(e.text);
    setError(e.text);
  };
  const retry = () => {
    setAnswers(emptyAnswers(qs.length));
    setIdemKey(crypto.randomUUID());
    setResult(null);
  };

  if (qs.length === 0) return <p class="note">{T.noQuiz}</p>;
  return (
    <>
      {qs.map((q, i) => (
        <Question
          key={q.id}
          q={q}
          index={i}
          chosen={answers[i] ?? null}
          correction={result?.corrections[i]}
          onPick={(o) => setAnswers(pick(answers, i, o))}
        />
      ))}
      {result ? (
        <Feedback result={result} onRetry={retry} />
      ) : (
        <SendBar error={error} sending={sending} ready={!!payload} onSend={submit} />
      )}
    </>
  );
}

function Unit({ unit, notice, reload }: { unit: UnitDetail; notice: string; reload: Reload }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <>
      <h3 ref={heading} tabIndex={-1} class="un-title">
        <span class="en un-num">{unitNumber(unit.position)}</span> {unit.title_ar}
        {unit.completed && <span class="pill p-good">{T.completed}</span>}
      </h3>
      <p class="lede en un-sub" lang="en">
        {unit.title_en}
      </p>
      <p class="un-obj">
        <strong>{T.objectives}</strong> {unit.objectives_ar}
      </p>
      {notice && (
        <p class="status" role="status">
          {notice}
        </p>
      )}
      <div class="un-cols">
        <Phrases unit={unit} />
        <section class="card" aria-labelledby="un-quiz">
          <h3 id="un-quiz">{T.quiz}</h3>
          <Quiz key={`${unit.id}:${notice}`} unit={unit} reload={reload} />
        </section>
      </div>
    </>
  );
}

type Reload = (notice: string) => void;

/** FR-09: one unit — objectives, phrases with listening, the quiz and its graded correction. */
export function UnitView({ id, onClose }: { id: string; onClose: () => void }) {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const load = useCallback(
    async (notice = '') => {
      const res = await loadUnit(id);
      if (res.ok) return setState({ phase: 'ready', unit: res.value, notice });
      if (res.error.kind !== 'unauthorized') {
        setState({ phase: 'error', text: errorText(res.error) });
      }
    },
    [id],
  );
  useEffect(() => void load(), [load]);

  return (
    <>
      <button type="button" class="btn ghost" onClick={onClose}>
        <span aria-hidden="true">{T.backArrow}</span> {T.allUnits}
      </button>
      {state.phase === 'loading' && (
        <p class="status" role="status" aria-live="polite">
          {T.loadingUnit}
        </p>
      )}
      {state.phase === 'error' && (
        <p class="status error" role="alert">
          {state.text}
        </p>
      )}
      {state.phase === 'ready' && (
        <Unit unit={state.unit} notice={state.notice} reload={(n) => void load(n)} />
      )}
    </>
  );
}
