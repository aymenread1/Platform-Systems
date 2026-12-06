import type { Branch, User, UserList } from '@beh/shared';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { USERS as T } from '../i18n/users.ts';
import {
  loadBranches,
  loadUsers,
  NO_FILTER,
  PAGE_SIZE,
  pages,
  pageText,
  ROLE_TEXT,
  seatText,
  setUserActive,
  type UserFilter,
} from '../lib/admin.ts';
import { adminErrorText } from '../lib/form.ts';
import { fill } from '../lib/i18n.ts';
import { ListState, SelectField, TextField } from '../ui/form.tsx';
import { useLoad } from '../ui/use-admin.ts';
import { UserFinal } from './user-final.tsx';
import { UserForm } from './user-form.tsx';
import { UserPrivacy } from './user-privacy.tsx';
import '../styles/admin.css';

const SEARCH_DELAY_MS = 300;

function Filters(p: {
  f: UserFilter;
  branches: readonly Branch[];
  onChange: (f: UserFilter) => void;
}) {
  const set = (k: keyof UserFilter) => (value: string) =>
    p.onChange({ ...p.f, [k]: value, offset: 0 });
  return (
    <div class="filters">
      <TextField id="uf-q" label={T.search} dir="auto" value={p.f.q} onInput={set('q')} />
      <SelectField
        id="uf-branch"
        label={T.branch}
        value={p.f.branch}
        onChange={set('branch')}
        options={[['', T.allBranches], ...p.branches.map((b) => [b.id, b.name] as const)]}
      />
      <SelectField
        id="uf-role"
        label={T.role}
        value={p.f.role}
        onChange={set('role')}
        options={[['', T.allRoles], ...Object.entries(ROLE_TEXT)]}
      />
      <SelectField
        id="uf-active"
        label={T.status}
        value={p.f.active}
        onChange={set('active')}
        options={[
          ['', T.all],
          ['true', T.active],
          ['false', T.inactive],
        ]}
      />
    </div>
  );
}

/** Name, email, role, branch, employee number and state of one user. */
function UserSummary({ u }: { u: User }) {
  return (
    <div class="item-main">
      <strong>{u.fullName}</strong>
      <bdi class="en muted" dir="ltr">
        {u.email}
      </bdi>
      <span class="pill">{ROLE_TEXT[u.role]}</span>
      {u.branchName && <span class="muted">{u.branchName}</span>}
      {u.employeeNo && <bdi class="muted">#{u.employeeNo}</bdi>}
      <span class={u.active ? 'pill ok' : 'pill off'}>{u.active ? T.active : T.inactive}</span>
    </div>
  );
}

function UserCard(p: {
  user: User;
  onEdit: () => void;
  onToggle: () => void;
  onErased: (text: string) => void;
}) {
  const u = p.user;
  const verb = u.active ? T.disable : T.enable;
  const [final, setFinal] = useState(false);
  return (
    <li class="card item">
      <UserSummary u={u} />
      <div class="row">
        <button
          type="button"
          class="btn ghost"
          aria-label={fill(T.editName, { name: u.fullName })}
          onClick={p.onEdit}
        >
          {T.edit}
        </button>
        <button
          type="button"
          class="btn ghost"
          aria-label={fill(T.verbName, { verb, name: u.fullName })}
          onClick={p.onToggle}
        >
          {verb}
        </button>
        {u.role === 'trainee' && (
          <button
            type="button"
            class="btn ghost"
            aria-expanded={final}
            aria-label={fill(T.finalAria, { name: u.fullName })}
            onClick={() => setFinal(!final)}
          >
            {T.final}
          </button>
        )}
        <UserPrivacy user={u} onErased={p.onErased} />
      </div>
      {final && <UserFinal userId={u.id} userName={u.fullName} />}
    </li>
  );
}

/** The page of users for `filter`, refreshed after a pause while typing. */
function useUsers(filter: UserFilter) {
  const [data, setData] = useState<UserList | null>(null);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(
      async () => {
        const res = await loadUsers(filter);
        if (!live) return;
        if (res.ok) {
          setError('');
          setData(res.value);
        } else if (res.error.kind !== 'unauthorized') setError(adminErrorText(res.error));
      },
      tick === 0 && filter.q === '' ? 0 : SEARCH_DELAY_MS,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [filter, tick]);
  return { data, error, reload: () => setTick((n) => n + 1) };
}

function Pager(p: { list: UserList; onPage: (offset: number) => void }) {
  const { offset, total, items } = p.list;
  const can = pages(offset, items.length, total);
  return (
    <nav class="row pager" aria-label={T.pagesLabel}>
      <button
        type="button"
        class="btn ghost"
        aria-disabled={!can.prev}
        onClick={() => can.prev && p.onPage(Math.max(0, offset - PAGE_SIZE))}
      >
        {T.prev}
      </button>
      <span role="status">{pageText(offset, items.length, total)}</span>
      <button
        type="button"
        class="btn ghost"
        aria-disabled={!can.next}
        onClick={() => can.next && p.onPage(offset + PAGE_SIZE)}
      >
        {T.next}
      </button>
    </nav>
  );
}

/** Seats in use (warning when full) and the last action's result. */
function Notices(p: { seats: UserList['seats'] | undefined; notice: string }) {
  const seats = p.seats ? seatText(p.seats.used, p.seats.limit) : null;
  return (
    <>
      {seats && (
        <p class={seats.full ? 'msg warn' : 'msg info'}>{fill(T.seats, { text: seats.text })}</p>
      )}
      <p class="msg ok" role="status">
        {p.notice}
      </p>
    </>
  );
}

/** Enables or disables `u`; the notice that says which, or why not. */
async function toggleNotice(u: User): Promise<string> {
  const res = await setUserActive(u.id, !u.active);
  if (!res.ok) return adminErrorText(res.error);
  return fill(res.value.active ? T.enabled : T.disabled, { name: u.fullName });
}

/**
 * FR-06 (bank_admin): search, filter and page the bank's users; add, edit, disable, enable.
 * FR-23: export a user's data, erase a trainee. `done` takes a notice template with {name}.
 */
export function Users() {
  const [filter, setFilter] = useState(NO_FILTER);
  const branches = useLoad(useCallback(loadBranches, []));
  const { data, error, reload } = useUsers(filter);
  const [editing, setEditing] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const branchList = branches.data?.items ?? [];
  const done = (u: User | null, text: string) => {
    setEditing(null);
    if (u) setNotice(fill(text, { name: u.fullName }));
    reload();
  };
  const tell = (text: string) => {
    setNotice(text);
    reload();
  };
  const row = (u: User) =>
    editing === u.id ? (
      <li key={u.id}>
        <UserForm user={u} branches={branchList} onDone={(x) => done(x, T.saved)} />
      </li>
    ) : (
      <UserCard
        key={u.id}
        user={u}
        onEdit={() => setEditing(u.id)}
        onToggle={() => void toggleNotice(u).then(tell)}
        onErased={tell}
      />
    );
  return (
    <div class="admin">
      <Notices seats={data?.seats} notice={notice} />
      <UserForm branches={branchList} onDone={(u) => done(u, T.added)} />
      <Filters f={filter} branches={branchList} onChange={setFilter} />
      <ListState
        loading={!data}
        error={error}
        empty={data && !data.items.length ? T.empty : null}
      />
      {data && data.items.length > 0 && (
        <ul class="items" aria-label={T.listLabel}>
          {data.items.map(row)}
        </ul>
      )}
      {data && <Pager list={data} onPage={(offset) => setFilter({ ...filter, offset })} />}
    </div>
  );
}
