import {
  LAGGARD_AVERAGE,
  LAGGARD_COMPLETION,
  type ReportBranch,
  type ReportSummary,
} from '@beh/shared';
import { REPORTS as T } from '../i18n/reports.ts';
import { fill } from '../lib/i18n.ts';
import {
  barPercent,
  LEVEL_ROWS,
  levelLabel,
  pct,
  pctText,
  type ReportFilter,
  reasons,
} from '../lib/reports.ts';
import { SelectField } from '../ui/form.tsx';

/** One date of the period, described by the error when there is one, else by the hint. */
function DateField(p: {
  k: 'from' | 'to';
  label: string;
  value: string;
  error: string;
  onChange: (v: string) => void;
}) {
  return (
    <div class="field">
      <label for={`rf-${p.k}`}>{p.label}</label>
      <input
        id={`rf-${p.k}`}
        class="input"
        type="date"
        value={p.value}
        aria-invalid={p.error ? true : undefined}
        aria-describedby={p.error ? 'rf-err' : 'rf-hint'}
        onInput={(e) => p.onChange(e.currentTarget.value)}
      />
    </div>
  );
}

/** Branch (when there is a choice) and an optional period of Riyadh days. */
export function Filters(p: {
  filter: ReportFilter;
  branches: readonly ReportBranch[];
  error: string;
  onChange: (f: ReportFilter) => void;
}) {
  const set = (k: keyof ReportFilter) => (value: string) => p.onChange({ ...p.filter, [k]: value });
  const date = (k: 'from' | 'to', label: string) => (
    <DateField k={k} label={label} value={p.filter[k]} error={p.error} onChange={set(k)} />
  );
  return (
    <fieldset class="card report-filters">
      <legend>{T.filters}</legend>
      <div class="filters">
        {p.branches.length > 1 && (
          <SelectField
            id="rf-branch"
            label={T.branch}
            value={p.filter.branch}
            onChange={set('branch')}
            options={[
              ['', T.allBranches],
              ...p.branches.map(
                (b) =>
                  [b.id, b.archived ? fill(T.archivedBranch, { name: b.name }) : b.name] as const,
              ),
            ]}
          />
        )}
        {date('from', T.from)}
        {date('to', T.to)}
      </div>
      {p.error ? (
        <p id="rf-err" class="field-err" role="alert">
          {p.error}
        </p>
      ) : (
        <p id="rf-hint" class="hint">
          {T.periodHint}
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
      <h3 id="lv-h">{T.levelsTitle}</h3>
      <table class="levels">
        <caption class="hint">{T.levelsCaption}</caption>
        <thead>
          <tr>
            <th scope="col">{T.level}</th>
            <th scope="col">{T.beforeProgram}</th>
            <th scope="col">{T.afterProgram}</th>
          </tr>
        </thead>
        <tbody>
          {LEVEL_ROWS.map(([k]) => (
            <tr key={k}>
              <th scope="row" class={k === 'none' ? '' : 'en'}>
                {levelLabel(k)}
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
      <h3 id="lg-h">{fill(T.laggardsTitle, { n: laggards.total })}</h3>
      <p class="hint">
        {fill(T.laggardsRule, {
          completion: pct(LAGGARD_COMPLETION),
          average: pct(LAGGARD_AVERAGE),
        })}
        {laggards.total > laggards.items.length &&
          fill(T.laggardsMore, { n: laggards.items.length })}
      </p>
      {laggards.items.length === 0 ? (
        <p class="msg ok">{T.noLaggards}</p>
      ) : (
        <ul class="items" aria-label={T.laggardsList}>
          {laggards.items.map((x) => (
            <li key={x.id} class="item lag">
              <div class="item-main">
                <strong>{x.fullName}</strong>
                <span class="muted">{x.branchName}</span>
                <span class="muted">
                  {fill(T.laggardScores, {
                    completion: pctText(x.completion),
                    average: pctText(x.average),
                  })}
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
        {T.noTrainees}
      </p>
    );
  }
  return (
    <>
      <div class="kpis">
        <Kpi value={String(data.trainees)} label={T.kpiTrainees} />
        <Kpi value={pctText(data.completion)} label={T.kpiCompletion} />
        <Kpi value={pctText(data.average)} label={T.kpiAverage} />
        <Kpi
          value={String(data.laggards.total)}
          label={T.kpiLaggards}
          warn={data.laggards.total > 0}
        />
      </div>
      <LevelChart levels={data.levels} />
      <Laggards laggards={data.laggards} />
    </>
  );
}
