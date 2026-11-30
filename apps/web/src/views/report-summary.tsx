import {
  LAGGARD_AVERAGE,
  LAGGARD_COMPLETION,
  type ReportBranch,
  type ReportSummary,
} from '@beh/shared';
import {
  barPercent,
  LEVEL_ROWS,
  pct,
  pctText,
  type ReportFilter,
  reasons,
} from '../lib/reports.ts';
import { SelectField } from '../ui/form.tsx';

/** Branch (when there is a choice) and an optional period of Riyadh days. */
export function Filters(p: {
  filter: ReportFilter;
  branches: readonly ReportBranch[];
  error: string;
  onChange: (f: ReportFilter) => void;
}) {
  const set = (k: keyof ReportFilter) => (value: string) => p.onChange({ ...p.filter, [k]: value });
  const date = (k: 'from' | 'to', label: string) => (
    <div class="field">
      <label for={`rf-${k}`}>{label}</label>
      <input
        id={`rf-${k}`}
        class="input"
        type="date"
        value={p.filter[k]}
        aria-invalid={p.error ? true : undefined}
        aria-describedby={p.error ? 'rf-err' : 'rf-hint'}
        onChange={(e) => set(k)(e.currentTarget.value)}
      />
    </div>
  );
  return (
    <fieldset class="card report-filters">
      <legend>التصفية</legend>
      <div class="filters">
        {p.branches.length > 1 && (
          <SelectField
            id="rf-branch"
            label="الفرع"
            value={p.filter.branch}
            onChange={set('branch')}
            options={[
              ['', 'كل الفروع'],
              ...p.branches.map((b) => [b.id, b.archived ? `${b.name} (مؤرشف)` : b.name] as const),
            ]}
          />
        )}
        {date('from', 'من تاريخ')}
        {date('to', 'إلى تاريخ')}
      </div>
      {p.error ? (
        <p id="rf-err" class="field-err" role="alert">
          {p.error}
        </p>
      ) : (
        <p id="rf-hint" class="hint">
          الفترة اختيارية (366 يومًا كحد أقصى) وتشمل يومي البداية والنهاية بتوقيت الرياض.
        </p>
      )}
    </fieldset>
  );
}

function Kpi(p: { value: string; label: string; warn?: boolean }) {
  return (
    <div class={p.warn ? 'card kpi warn' : 'card kpi'}>
      <div class="n">{p.value}</div>
      <div class="l">{p.label}</div>
    </div>
  );
}

/** Before / after counts per level as an accessible table with bars drawn beside each number. */
function LevelChart({ levels }: { levels: ReportSummary['levels'] }) {
  const max = Math.max(...LEVEL_ROWS.flatMap(([k]) => [levels.before[k], levels.after[k]]));
  const cell = (n: number, kind: 'before' | 'after') => (
    <td>
      <span class="bar-cell">
        {/* SVG presentation attributes, not inline styles (the CSP allows no style attribute). */}
        <svg class="bar" viewBox="0 0 100 12" preserveAspectRatio="none" aria-hidden="true">
          <rect width="100" height="12" rx="3" fill="var(--lav)" />
          <rect
            width={barPercent(n, max)}
            height="12"
            rx="3"
            fill={kind === 'before' ? 'var(--purple)' : 'var(--teal)'}
          />
        </svg>
        <span class="bar-n">{n}</span>
      </span>
    </td>
  );
  return (
    <section class="card" aria-labelledby="lv-h">
      <h3 id="lv-h">توزيع المستويات</h3>
      <table class="levels">
        <caption class="hint">
          عدد المتدربين في كل مستوى قبل البرنامج (أول تحديد مستوى) وبعده (التقييم الختامي).
        </caption>
        <thead>
          <tr>
            <th scope="col">المستوى</th>
            <th scope="col">قبل البرنامج</th>
            <th scope="col">بعد البرنامج</th>
          </tr>
        </thead>
        <tbody>
          {LEVEL_ROWS.map(([k, label]) => (
            <tr key={k}>
              <th scope="row" class={k === 'none' ? '' : 'en'}>
                {label}
              </th>
              {cell(levels.before[k], 'before')}
              {cell(levels.after[k], 'after')}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Laggards({ laggards }: { laggards: ReportSummary['laggards'] }) {
  return (
    <section class="card" aria-labelledby="lg-h">
      <h3 id="lg-h">تنبيهات المتأخرين ({laggards.total})</h3>
      <p class="hint">
        إكمال أقل من {pct(LAGGARD_COMPLETION)} أو متوسط اختبارات أقل من {pct(LAGGARD_AVERAGE)}.
        {laggards.total > laggards.items.length &&
          ` تظهر أول ${laggards.items.length}، والبقية في جدول المتدربين.`}
      </p>
      {laggards.items.length === 0 ? (
        <p class="msg ok">لا يوجد متأخرون.</p>
      ) : (
        <ul class="items" aria-label="المتأخرون">
          {laggards.items.map((x) => (
            <li key={x.id} class="item lag">
              <div class="item-main">
                <strong>{x.fullName}</strong>
                <span class="muted">{x.branchName}</span>
                <span class="muted">
                  الإكمال {pctText(x.completion)} · المتوسط {pctText(x.average)}
                </span>
              </div>
              <div class="row">
                {reasons(x).map((r) => (
                  <span key={r} class="pill warn">
                    {r}
                  </span>
                ))}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** FR-15 measures of the chosen scope, or the empty state when it has no active trainee. */
export function Summary({ data }: { data: ReportSummary }) {
  if (data.trainees === 0) {
    return (
      <p class="card status" role="status">
        لا يوجد متدربون نشطون في هذا النطاق بعد، فلا توجد أرقام لعرضها.
      </p>
    );
  }
  return (
    <>
      <div class="kpis">
        <Kpi value={String(data.trainees)} label="عدد المتدربين" />
        <Kpi value={pctText(data.completion)} label="متوسط الإكمال" />
        <Kpi value={pctText(data.average)} label="متوسط نتائج الاختبارات" />
        <Kpi value={String(data.laggards.total)} label="متأخرون" warn={data.laggards.total > 0} />
      </div>
      <LevelChart levels={data.levels} />
      <Laggards laggards={data.laggards} />
    </>
  );
}
