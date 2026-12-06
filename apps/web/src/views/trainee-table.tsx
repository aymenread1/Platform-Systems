import type { ReportSort, TraineePage, TraineeRow } from '@beh/shared';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { REPORTS as T } from '../i18n/reports.ts';
import { exportPath } from '../lib/download.ts';
import { adminErrorText } from '../lib/form.ts';
import { fill } from '../lib/i18n.ts';
import {
  FIRST_TABLE,
  loadTrainees,
  nextSort,
  pageCount,
  pctText,
  type ReportFilter,
  reasons,
  type TableState,
} from '../lib/reports.ts';
import { DownloadButton } from '../ui/download-button.tsx';
import { ListState, SelectField, TextField } from '../ui/form.tsx';

const SEARCH_DELAY_MS = 300;
/** Sortable columns and their dictionary keys (labels are read on render). */
const COLUMNS: ReadonlyArray<[ReportSort, keyof typeof T]> = [
  ['name', 'colName'],
  ['branch', 'colBranch'],
  ['completion', 'colCompletion'],
  ['average', 'colAverage'],
  ['before', 'colBefore'],
  ['after', 'colAfter'],
];

/** One page for `filter` and `t`; a search waits for a pause in typing; older answers lose. */
function usePage(filter: ReportFilter, t: TableState, enabled: boolean) {
  const [data, setData] = useState<TraineePage | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const timer = setTimeout(
      async () => {
        const res = await loadTrainees(filter, t);
        if (!live) return;
        if (res.ok) {
          setError('');
          setData(res.value);
        } else if (res.error.kind !== 'unauthorized') setError(adminErrorText(res.error));
      },
      t.q ? SEARCH_DELAY_MS : 0,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [filter, t, enabled]);
  return { data, error };
}

function SortHeader(p: { col: ReportSort; label: string; t: TableState; onSort: () => void }) {
  const active = p.t.sort === p.col;
  const dir = active && p.t.dir === 'desc' ? 'descending' : 'ascending';
  return (
    <th scope="col" aria-sort={active ? dir : undefined}>
      <button type="button" class="sort" onClick={p.onSort}>
        {p.label}
        <span aria-hidden="true">{active ? (p.t.dir === 'asc' ? ' ▲' : ' ▼') : ''}</span>
      </button>
    </th>
  );
}

function Row({ x }: { x: TraineeRow }) {
  const why = reasons(x);
  return (
    <tr>
      <th scope="row">
        {x.fullName}
        <bdi class="en muted" dir="ltr">
          {x.email}
        </bdi>
      </th>
      <td>{x.branchName}</td>
      <td>{pctText(x.completion)}</td>
      <td>{pctText(x.average)}</td>
      <td class="en">{x.before ?? '—'}</td>
      <td class="en">{x.after ?? '—'}</td>
      <td>{why.length ? <span class="pill warn">{why.join(T.listSep)}</span> : '—'}</td>
    </tr>
  );
}

function Pager(p: { page: TraineePage; onPage: (n: number) => void; onSize: (n: number) => void }) {
  const last = pageCount(p.page.total, p.page.pageSize);
  const prev = p.page.page > 1;
  const next = p.page.page < last;
  return (
    <div class="spread">
      <nav class="row pager" aria-label={T.pagerLabel}>
        <button
          type="button"
          class="btn ghost"
          aria-disabled={!prev}
          onClick={() => prev && p.onPage(p.page.page - 1)}
        >
          {T.prev}
        </button>
        <span role="status">
          {fill(T.pageStatus, { page: p.page.page, last, total: p.page.total })}
        </span>
        <button
          type="button"
          class="btn ghost"
          aria-disabled={!next}
          onClick={() => next && p.onPage(p.page.page + 1)}
        >
          {T.next}
        </button>
      </nav>
      <SelectField
        id="rt-size"
        label={T.pageSize}
        value={String(p.page.pageSize)}
        onChange={(v) => p.onSize(Number(v))}
        options={['10', '25', '50', '100'].map((n) => [n, n] as const)}
      />
    </div>
  );
}

/** FR-17: the table on screen (filters, search, sort; every page) as a workbook or a PDF. */
function ExportBar(p: { filter: ReportFilter; t: TableState }) {
  return (
    <div class="row export">
      <DownloadButton
        path={exportPath(p.filter, p.t, 'xlsx')}
        label={T.exportExcel}
        fallbackName="trainees.xlsx"
        ghost
      />
      <DownloadButton
        path={exportPath(p.filter, p.t, 'pdf')}
        label={T.exportPdf}
        fallbackName="trainees.pdf"
        ghost
      />
    </div>
  );
}

/** The page of trainees under headers that sort by their column. */
function Table(p: { items: TraineeRow[]; t: TableState; onSort: (col: ReportSort) => void }) {
  return (
    <div class="table-wrap">
      <table class="trainees">
        <thead>
          <tr>
            {COLUMNS.map(([col, key]) => (
              <SortHeader key={col} col={col} label={T[key]} t={p.t} onSort={() => p.onSort(col)} />
            ))}
            <th scope="col">{T.colAlert}</th>
          </tr>
        </thead>
        <tbody>
          {p.items.map((x) => (
            <Row key={x.id} x={x} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** FR-16 trainee table: search, sort by any column, page through; same filter as the summary. */
export function TraineeTable(p: { filter: ReportFilter; enabled: boolean }) {
  const [st, setSt] = useState({ ...FIRST_TABLE, filter: p.filter });
  // A new filter starts again from the first page (search and sort are kept).
  const t = useMemo(() => (st.filter === p.filter ? st : { ...st, page: 1 }), [st, p.filter]);
  const setT = (next: TableState) => setSt({ ...next, filter: p.filter });
  const { data, error } = usePage(p.filter, t, p.enabled);
  return (
    <section class="card" aria-labelledby="rt-h">
      <div class="spread">
        <h3 id="rt-h">{T.traineesTitle}</h3>
        <ExportBar filter={p.filter} t={t} />
      </div>
      <TextField
        id="rt-q"
        label={T.search}
        dir="auto"
        maxLength={100}
        value={t.q}
        onInput={(q) => setT({ ...t, q, page: 1 })}
      />
      <ListState
        loading={!data}
        error={error}
        empty={data && data.total === 0 ? T.noMatch : null}
      />
      {data && data.items.length > 0 && (
        <Table items={data.items} t={t} onSort={(col) => setT(nextSort(t, col))} />
      )}
      {data && data.total > 0 && (
        <Pager
          page={data}
          onPage={(page) => setT({ ...t, page })}
          onSize={(pageSize) => setT({ ...t, pageSize, page: 1 })}
        />
      )}
    </section>
  );
}
