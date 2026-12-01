import type { AuditListResponse, Tenant } from '@beh/shared';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { AUDIT as T } from '../i18n/audit.ts';
import { loadTenants } from '../lib/admin.ts';
import {
  AUDIT_ACTIONS,
  AUDIT_SIZES,
  type AuditFilter,
  bankName,
  type Cursors,
  current,
  FIRST_AUDIT,
  FIRST_PAGE,
  formatAt,
  loadAudit,
  newer,
  older,
} from '../lib/audit.ts';
import { adminErrorText } from '../lib/form.ts';
import { fill } from '../lib/i18n.ts';
import { ListState, SelectField } from '../ui/form.tsx';
import { useLoad } from '../ui/use-admin.ts';
import '../styles/admin.css';
import '../styles/audit.css';

type Item = AuditListResponse['items'][number];

function Filters(p: {
  f: AuditFilter;
  banks: readonly Tenant[];
  onChange: (f: AuditFilter) => void;
}) {
  return (
    <div class="filters">
      <SelectField
        id="af-bank"
        label={T.bank}
        value={p.f.tenant}
        onChange={(tenant) => p.onChange({ ...p.f, tenant })}
        options={[['', T.allBanks], ...p.banks.map((b) => [b.id, bankName(b)] as const)]}
      />
      <SelectField
        id="af-action"
        label={T.action}
        value={p.f.action}
        onChange={(v) => p.onChange({ ...p.f, action: AUDIT_ACTIONS.find((a) => a === v) ?? '' })}
        options={[['', T.allActions], ...AUDIT_ACTIONS.map((a) => [a, a] as const)]}
      />
      <SelectField
        id="af-size"
        label={T.size}
        value={String(p.f.limit)}
        onChange={(v) => p.onChange({ ...p.f, limit: Number(v) })}
        options={AUDIT_SIZES.map((n) => [String(n), String(n)] as const)}
      />
    </div>
  );
}

/** The page at the newest cursor of `cursors`; an older answer never replaces a newer one. */
function usePage(filter: AuditFilter, cursors: Cursors) {
  const [data, setData] = useState<AuditListResponse | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setData(null);
    setError('');
    void loadAudit(filter, current(cursors)).then((res) => {
      if (!live) return;
      if (res.ok) setData(res.value);
      else if (res.error.kind !== 'unauthorized') setError(adminErrorText(res.error));
    });
    return () => {
      live = false;
    };
  }, [filter, cursors]);
  return { data, error };
}

const Ltr = (p: { text: string | null }) =>
  p.text ? (
    <bdi dir="ltr" class="en">
      {p.text}
    </bdi>
  ) : (
    <span class="muted">{T.none}</span>
  );

function Row(p: { x: Item; bank: (id: string | null) => string }) {
  const { x } = p;
  return (
    <tr>
      <td data-label={T.colTime}>
        <time dateTime={x.at}>{formatAt(x.at)}</time>
      </td>
      <td data-label={T.colBank}>{p.bank(x.tenantId)}</td>
      <td data-label={T.colActor}>
        <Ltr text={x.actorId} />
      </td>
      <td data-label={T.colAction}>
        <Ltr text={x.action} />
      </td>
      <td data-label={T.colTarget}>
        <Ltr text={x.target} />
      </td>
      <td data-label={T.colIp}>
        <Ltr text={x.ip} />
      </td>
    </tr>
  );
}

function Pager(p: { cursors: Cursors; next: string | null; onGo: (c: Cursors) => void }) {
  const canNewer = p.cursors.length > 1;
  const canOlder = p.next !== null;
  return (
    <nav class="row pager" aria-label={T.pagesLabel}>
      <button
        type="button"
        class="btn ghost"
        aria-disabled={!canNewer}
        onClick={() => canNewer && p.onGo(newer(p.cursors))}
      >
        {T.newer}
      </button>
      <span role="status">{fill(T.page, { n: p.cursors.length })}</span>
      <button
        type="button"
        class="btn ghost"
        aria-disabled={!canOlder}
        onClick={() => canOlder && p.onGo(older(p.cursors, p.next))}
      >
        {T.older}
      </button>
    </nav>
  );
}

/** FR-22 (platform_admin): the audit log, newest first, by bank and action, in keyset pages. */
export function Audit() {
  const [state, setState] = useState({ filter: FIRST_AUDIT, cursors: FIRST_PAGE });
  const banks = useLoad(useCallback(() => loadTenants(), []));
  const { data, error } = usePage(state.filter, state.cursors);
  const names = new Map((banks.data?.items ?? []).map((b) => [b.id, bankName(b)]));
  const bank = (id: string | null) => (id ? (names.get(id) ?? id) : T.platform);
  return (
    <div class="admin audit">
      <p class="msg info">{T.note}</p>
      <Filters
        f={state.filter}
        banks={banks.data?.items ?? []}
        onChange={(filter) => setState({ filter, cursors: FIRST_PAGE })}
      />
      <ListState
        loading={!data && !error}
        error={error}
        empty={data && data.items.length === 0 ? T.empty : null}
      />
      {data && data.items.length > 0 && (
        <table class="audit-log" aria-label={T.table}>
          <thead>
            <tr>
              {[T.colTime, T.colBank, T.colActor, T.colAction, T.colTarget, T.colIp].map((c) => (
                <th key={c} scope="col">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.items.map((x) => (
              <Row key={x.id} x={x} bank={bank} />
            ))}
          </tbody>
        </table>
      )}
      {data && (data.items.length > 0 || state.cursors.length > 1) && (
        <Pager
          cursors={state.cursors}
          next={data.nextBefore}
          onGo={(cursors) => setState({ ...state, cursors })}
        />
      )}
    </div>
  );
}
