import type { ScenarioSummary } from '@beh/shared';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { errorText } from '../lib/auth.ts';
import { byLevel, loadScenarios } from '../lib/scenarios.ts';
import { ScenarioRun } from './simulator-run.tsx';
import '../styles/placement.css';
import '../styles/units.css';
import '../styles/vocab.css';

type State =
  | { phase: 'loading' }
  | { phase: 'error'; text: string }
  | { phase: 'list'; scenarios: ScenarioSummary[] };

function ScenarioCard({ s, onOpen }: { s: ScenarioSummary; onOpen: (id: string) => void }) {
  return (
    <li class="card sim-card">
      <div class="un-head">
        <h4 class="en" lang="en" id={`sc-${s.id}`}>
          {s.title_en}
        </h4>
        <span class="pill p-lav en">{s.level}</span>
      </div>
      <p>{s.title_ar}</p>
      {s.last ? (
        <p class="note">
          آخر نتيجة (المعتمدة):{' '}
          <b class="en" dir="ltr">
            {s.last.percent}%
          </b>
          {' · الأفضل: '}
          <span class="en" dir="ltr">
            {s.best}%
          </span>
        </p>
      ) : (
        <p class="note">لم تجرّب هذا الموقف بعد.</p>
      )}
      <button
        type="button"
        class="btn"
        aria-describedby={`sc-${s.id}`}
        onClick={() => onOpen(s.id)}
      >
        {s.last ? 'إعادة الموقف' : 'ابدأ الموقف'}
      </button>
    </li>
  );
}

function List({
  scenarios,
  onOpen,
}: {
  scenarios: ScenarioSummary[];
  onOpen: (id: string) => void;
}) {
  if (scenarios.length === 0) return <p class="status">لا توجد مواقف منشورة حاليًا.</p>;
  return (
    <>
      <p class="lede">
        مواقف حقيقية من العمل اليومي. اختر أفضل رد في كل خطوة لترى تقييمه فورًا، واستمع لكلام العميل
        بلكنة بريطانية. تُحتسب النتيجة على الخادم، وآخر محاولة هي المعتمدة.
      </p>
      {byLevel(scenarios).map((g) => (
        <section key={g.level} aria-labelledby={`lv-${g.level}`}>
          <h3 class="sim-level" id={`lv-${g.level}`}>
            المستوى <span class="en">{g.level}</span>
          </h3>
          <ul class="un-grid">
            {g.scenarios.map((s) => (
              <ScenarioCard key={s.id} s={s} onOpen={onOpen} />
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

/** FR-11: the counter simulator — scenarios by level, or one scenario being played. */
export function Simulator() {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(async () => {
    setState({ phase: 'loading' });
    const res = await loadScenarios();
    if (res.ok) return setState({ phase: 'list', scenarios: res.value.scenarios });
    if (res.error.kind !== 'unauthorized') setState({ phase: 'error', text: errorText(res.error) });
  }, []);
  useEffect(() => void load(), [load]);

  if (open) {
    const close = () => {
      setOpen(null);
      void load();
    };
    return <ScenarioRun id={open} onClose={close} />;
  }
  if (state.phase === 'loading') {
    return (
      <p class="status" role="status" aria-live="polite">
        جارٍ تحميل المواقف…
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
  return <List scenarios={state.scenarios} onOpen={setOpen} />;
}
