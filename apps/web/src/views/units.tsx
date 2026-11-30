import type { UnitSummary } from '@beh/shared';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { errorText } from '../lib/auth.ts';
import { loadUnits, unitNumber } from '../lib/units.ts';
import { UnitView } from './unit-detail.tsx';
import '../styles/placement.css';
import '../styles/units.css';

type State =
  | { phase: 'loading' }
  | { phase: 'error'; text: string }
  | { phase: 'list'; units: UnitSummary[] };

function Progress({ u }: { u: UnitSummary }) {
  if (!u.last) return <p class="note un-score">لم تحاول اختبار الوحدة بعد.</p>;
  return (
    <p class="note un-score">
      آخر محاولة: {u.last.right} من {u.last.total}
      {u.best && ` · الأفضل: ${u.best.right} من ${u.best.total}`}
    </p>
  );
}

function UnitCard({ u, onOpen }: { u: UnitSummary; onOpen: (id: string) => void }) {
  return (
    <li class="card un-card">
      <span class="un-num en" aria-hidden="true">
        {unitNumber(u.position)}
      </span>
      <div class="un-body">
        <div class="un-head">
          <h3 class="en" lang="en" id={`un-${u.id}`}>
            {u.title_en}
          </h3>
          {u.completed ? (
            <span class="pill p-good">مكتملة</span>
          ) : (
            <span class="pill p-lav">غير مكتملة</span>
          )}
        </div>
        <p class="un-ar">{u.title_ar}</p>
        <p class="note">{u.objectives_ar}</p>
        <Progress u={u} />
        <button
          type="button"
          class={u.completed ? 'btn ghost' : 'btn'}
          aria-describedby={`un-${u.id}`}
          onClick={() => onOpen(u.id)}
        >
          {u.completed ? 'مراجعة الوحدة' : 'ابدأ الوحدة'}
        </button>
      </div>
    </li>
  );
}

function List({ units, onOpen }: { units: UnitSummary[]; onOpen: (id: string) => void }) {
  if (units.length === 0) return <p class="status">لا توجد وحدات منشورة حاليًا.</p>;
  const done = units.filter((u) => u.completed).length;
  return (
    <>
      <p class="lede">
        وحدات تغطي مواقف العمل المصرفي. افتح الوحدة لتستمع للعبارات وتحل الاختبار القصير؛ تكتمل
        الوحدة عند الإجابة الصحيحة عن ثلثي الأسئلة على الأقل.
      </p>
      <p class="un-total" role="status">
        أكملت {done} من {units.length} وحدات.
      </p>
      <ul class="un-grid">
        {units.map((u) => (
          <UnitCard key={u.id} u={u} onOpen={onOpen} />
        ))}
      </ul>
    </>
  );
}

/** FR-09: the units tab — the list with completion badges, or one open unit. */
export function Units() {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(async () => {
    setState({ phase: 'loading' });
    const res = await loadUnits();
    if (res.ok) return setState({ phase: 'list', units: res.value.units });
    if (res.error.kind !== 'unauthorized') setState({ phase: 'error', text: errorText(res.error) });
  }, []);
  useEffect(() => void load(), [load]);

  if (open) {
    const close = () => {
      setOpen(null);
      void load();
    };
    return <UnitView id={open} onClose={close} />;
  }
  if (state.phase === 'loading') {
    return (
      <p class="status" role="status" aria-live="polite">
        جارٍ تحميل الوحدات…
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
  return <List units={state.units} onOpen={setOpen} />;
}
