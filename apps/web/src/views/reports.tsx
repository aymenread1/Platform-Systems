import type { ReportSummary } from '@beh/shared';
import { useEffect, useState } from 'preact/hooks';
import { adminErrorText } from '../lib/form.ts';
import { loadSummary, NO_REPORT_FILTER, periodError, type ReportFilter } from '../lib/reports.ts';
import { ListState } from '../ui/form.tsx';
import { Filters, Summary } from './report-summary.tsx';
import { TraineeTable } from './trainee-table.tsx';
import '../styles/admin.css';
import '../styles/home.css';
import '../styles/reports.css';

/** The summary for `filter` (not sent while the period is invalid); an older answer never wins. */
function useSummary(filter: ReportFilter, enabled: boolean) {
  const [data, setData] = useState<ReportSummary | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void loadSummary(filter).then((res) => {
      if (!live) return;
      if (res.ok) {
        setError('');
        setData(res.value);
      } else if (res.error.kind !== 'unauthorized') setError(adminErrorText(res.error));
    });
    return () => {
      live = false;
    };
  }, [filter, enabled]);
  return { data, error };
}

function ReportPage(p: { lede: string; table: boolean }) {
  const [filter, setFilter] = useState(NO_REPORT_FILTER);
  const invalid = periodError(filter);
  const { data, error } = useSummary(filter, invalid === '');
  return (
    <div class="admin reports">
      <p class="lede">{p.lede}</p>
      <Filters
        filter={filter}
        branches={data?.branches ?? []}
        error={invalid}
        onChange={setFilter}
      />
      <ListState loading={!data} error={error} empty={null} />
      {data && <Summary data={data} />}
      {p.table && data && data.trainees > 0 && (
        <TraineeTable filter={filter} enabled={invalid === ''} />
      )}
    </div>
  );
}

/** FR-15 (manager): the dashboard of the branches assigned to the signed-in manager. */
export function BranchBoard() {
  return (
    <ReportPage lede="أرقام فروعك المسندة إليك فقط: التقدم والمستويات والمتأخرون." table={false} />
  );
}

/** FR-16 (bank_admin: the bank; manager: own branches): summary and the trainee table. */
export function Reports() {
  return (
    <ReportPage lede="المؤشرات نفسها مع التصفية حسب الفرع والفترة، وجدول المتدربين." table={true} />
  );
}
