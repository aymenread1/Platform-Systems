import type { FinalAttempt, FinalResult } from '@beh/shared';
import { useEffect, useRef, useState } from 'preact/hooks';
import { FINAL_UI } from '../i18n/final.ts';
import { formatClock, remainingSeconds } from '../lib/countdown.ts';
import { finalErrorText, localDeadline, sendFinal, toFinalPayload } from '../lib/final.ts';
import { fill } from '../lib/i18n.ts';

/** Seconds left until the server's deadline (device clock offset applied), ticking each second. */
function useTimeLeft(attempt: FinalAttempt): number {
  const deadline = useRef(localDeadline(attempt, Date.now()));
  const [left, setLeft] = useState(() => remainingSeconds(deadline.current, Date.now()));
  useEffect(() => {
    const id = setInterval(() => setLeft(remainingSeconds(deadline.current, Date.now())), 1000);
    return () => clearInterval(id);
  }, []);
  return left;
}

function Timer({ left }: { left: number }) {
  const low = left <= 300;
  return (
    <p class={low ? 'fx-timer low' : 'fx-timer'}>
      {FINAL_UI.timeLeft}{' '}
      <span class="en" dir="ltr">
        {formatClock(left)}
      </span>
      {low && (
        <span class="sr-only" role="status">
          {FINAL_UI.lowTime}
        </span>
      )}
    </p>
  );
}

interface QuestionProps {
  attempt: FinalAttempt;
  index: number;
  chosen: number | null;
  onChoose: (option: number) => void;
}

function Question({ attempt, index, chosen, onChoose }: QuestionProps) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), [index]);
  const q = attempt.questions[index] as FinalAttempt['questions'][number];
  const total = attempt.questions.length;
  return (
    <>
      <div class="pl-progress">
        <h3 ref={heading} tabIndex={-1} id="fx-q-title">
          {fill(FINAL_UI.question, { n: index + 1, total })}
        </h3>
        <progress max={total} value={index + 1} aria-label={FINAL_UI.progress} />
      </div>
      <fieldset class="pl-options" aria-describedby="fx-q-title">
        <legend class="en pl-question" lang="en">
          {q.text}
        </legend>
        {q.options.map((o, j) => (
          <button
            type="button"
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
    </>
  );
}

function Nav(p: { index: number; total: number; onGo: (i: number) => void }) {
  return (
    <div class="pl-actions fx-nav">
      <button
        type="button"
        class="btn ghost"
        disabled={p.index === 0}
        onClick={() => p.onGo(p.index - 1)}
      >
        {FINAL_UI.previous}
      </button>
      <button
        type="button"
        class="btn ghost"
        disabled={p.index === p.total - 1}
        onClick={() => p.onGo(p.index + 1)}
      >
        {FINAL_UI.next}
      </button>
    </div>
  );
}

interface TestProps {
  attempt: FinalAttempt;
  onDone: (r: FinalResult) => void;
  onClosed: (text: string) => void;
}

/** Sends the sheet once at a time; at 0:00 the answers so far go by themselves. */
function useSubmit(p: TestProps, answers: Array<number | null>, left: number) {
  const { attempt, onDone, onClosed } = p;
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const sent = useRef(false);
  const auto = useRef(false);
  const submit = async () => {
    if (sent.current) return;
    sent.current = true;
    setSending(true);
    setError('');
    const res = await sendFinal(attempt.id, toFinalPayload(attempt, answers));
    setSending(false);
    if (res.ok) return onDone(res.value);
    sent.current = false;
    if (res.error.kind === 'unauthorized') return;
    if (res.error.kind === 'conflict') return onClosed(finalErrorText(res.error));
    setError(finalErrorText(res.error));
  };
  // At 0:00 the answers so far are sent (the server still accepts them for 60 s).
  useEffect(() => {
    if (left > 0 || auto.current) return;
    auto.current = true;
    void submit();
  });
  return { sending, error, submit };
}

/** FR-18: one attempt — 20 questions, free navigation, the server's 40-minute timer. */
export function FinalTest(props: TestProps) {
  const { attempt } = props;
  const [answers, setAnswers] = useState<Array<number | null>>(() =>
    attempt.questions.map(() => null),
  );
  const [index, setIndex] = useState(0);
  const left = useTimeLeft(attempt);
  const { sending, error, submit } = useSubmit(props, answers, left);
  const total = attempt.questions.length;
  const answered = answers.filter((a) => a !== null).length;

  const choose = (o: number) => setAnswers(answers.map((a, i) => (i === index ? o : a)));

  return (
    <div class="card">
      <Timer left={left} />
      <Question attempt={attempt} index={index} chosen={answers[index] ?? null} onChoose={choose} />
      <Nav index={index} total={total} onGo={setIndex} />
      <p>{fill(FINAL_UI.answered, { n: answered, total })}</p>
      <p class="msg err" role="alert">
        {error}
      </p>
      <button
        type="button"
        class="btn"
        aria-busy={sending}
        disabled={sending}
        onClick={() => void submit()}
      >
        {sending ? FINAL_UI.sending : FINAL_UI.submit}
      </button>
    </div>
  );
}
