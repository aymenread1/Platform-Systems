import type {
  PlacementPublicQuestion,
  PlacementResult,
  PlacementStatus,
  PlacementView,
} from '@beh/shared';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { errorText } from '../lib/auth.ts';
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
        <p class="lede">
          اختبار قصير من {count} سؤالًا يقدّر مستواك وفق الإطار الأوروبي (CEFR). النتيجة تقديرية؛
          يؤكدها المدرب في أول جلسة.
        </p>
        <button type="button" class="btn" onClick={onStart}>
          ابدأ الاختبار
        </button>
      </div>
    );
  }
  return (
    <div class="card hl">
      <h3>
        مستواك: <span class="en">{latest.level}</span>
      </h3>
      <p>{LEVEL_TEXT[latest.level]}</p>
      <ResultLine r={official} label="النتيجة الرسمية (قبل البرنامج)" />
      {latest.id !== official.id && <ResultLine r={latest} label="آخر محاولة" />}
      {status.canAttempt && count > 0 ? (
        <button type="button" class="btn ghost" onClick={onStart}>
          إعادة الاختبار
        </button>
      ) : (
        <p class="note">
          يمكنك إعادة الاختبار مرة واحدة كل 30 يومًا. المحاولة التالية متاحة في{' '}
          {formatDate(status.nextAttemptAt ?? latest.at)}.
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
          سؤال {index + 1} من {total}
        </h3>
        <progress max={total} value={index} aria-label="التقدّم في الاختبار" />
      </div>
      {listen && canSpeak(window) && (
        <div class="pl-listen">
          <button type="button" class="btn ghost" onClick={() => speak(window, listen)}>
            استمع للمقطع
          </button>
          <span class="note">استمع ثم أجب.</span>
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
          السؤال السابق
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
        مراجعة قبل الإرسال
      </h3>
      <p>
        أجبت عن {answeredCount(sheet)} من {sheet.answers.length} سؤالًا. بعد الإرسال يُحسب مستواك ولا
        يمكن تعديل الإجابات.
      </p>
      <p class="msg err" role="alert">
        {error}
      </p>
      <div class="pl-actions">
        <button type="button" class="btn" aria-busy={sending} disabled={!ready} onClick={onSubmit}>
          {sending ? 'جارٍ الإرسال…' : 'إرسال الإجابات'}
        </button>
        <button type="button" class="btn ghost" onClick={onBack}>
          السؤال السابق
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
        نتيجتك: <span class="en">{result.level}</span> <span class="en">({result.score}%)</span>
      </h3>
      <p>{LEVEL_TEXT[result.level]}</p>
      {official && <p class="note">هذه نتيجتك الرسمية قبل البرنامج.</p>}
      <a class="btn" href="#/units">
        ابدأ الوحدات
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
    return <p class="status">لا توجد أسئلة منشورة لاختبار تحديد المستوى حاليًا.</p>;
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
        جارٍ تحميل الاختبار…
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
          إعادة المحاولة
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
