import type { Branch, User, UserList } from '@beh/shared';
import { useCallback, useEffect, useState } from 'preact/hooks';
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
      <TextField
        id="uf-q"
        label="بحث بالاسم أو البريد أو الرقم الوظيفي"
        dir="auto"
        value={p.f.q}
        onInput={set('q')}
      />
      <SelectField
        id="uf-branch"
        label="الفرع"
        value={p.f.branch}
        onChange={set('branch')}
        options={[['', 'كل الفروع'], ...p.branches.map((b) => [b.id, b.name] as const)]}
      />
      <SelectField
        id="uf-role"
        label="الدور"
        value={p.f.role}
        onChange={set('role')}
        options={[['', 'كل الأدوار'], ...Object.entries(ROLE_TEXT)]}
      />
      <SelectField
        id="uf-active"
        label="الحالة"
        value={p.f.active}
        onChange={set('active')}
        options={[
          ['', 'الكل'],
          ['true', 'نشط'],
          ['false', 'معطّل'],
        ]}
      />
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
  const verb = u.active ? 'تعطيل' : 'تفعيل';
  const [final, setFinal] = useState(false);
  return (
    <li class="card item">
      <div class="item-main">
        <strong>{u.fullName}</strong>
        <bdi class="en muted" dir="ltr">
          {u.email}
        </bdi>
        <span class="pill">{ROLE_TEXT[u.role]}</span>
        {u.branchName && <span class="muted">{u.branchName}</span>}
        {u.employeeNo && <bdi class="muted">#{u.employeeNo}</bdi>}
        <span class={u.active ? 'pill ok' : 'pill off'}>{u.active ? 'نشط' : 'معطّل'}</span>
      </div>
      <div class="row">
        <button
          type="button"
          class="btn ghost"
          aria-label={`تعديل ${u.fullName}`}
          onClick={p.onEdit}
        >
          تعديل
        </button>
        <button
          type="button"
          class="btn ghost"
          aria-label={`${verb} ${u.fullName}`}
          onClick={p.onToggle}
        >
          {verb}
        </button>
        {u.role === 'trainee' && (
          <button
            type="button"
            class="btn ghost"
            aria-expanded={final}
            aria-label={`التقييم الختامي والشهادة: ${u.fullName}`}
            onClick={() => setFinal(!final)}
          >
            التقييم والشهادة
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
    <nav class="row pager" aria-label="صفحات المستخدمين">
      <button
        type="button"
        class="btn ghost"
        aria-disabled={!can.prev}
        onClick={() => can.prev && p.onPage(Math.max(0, offset - PAGE_SIZE))}
      >
        السابق
      </button>
      <span role="status">{pageText(offset, items.length, total)}</span>
      <button
        type="button"
        class="btn ghost"
        aria-disabled={!can.next}
        onClick={() => can.next && p.onPage(offset + PAGE_SIZE)}
      >
        التالي
      </button>
    </nav>
  );
}

/** Seats in use (warning when full) and the last action's result. */
function Notices(p: { seats: UserList['seats'] | undefined; notice: string }) {
  const seats = p.seats ? seatText(p.seats.used, p.seats.limit) : null;
  return (
    <>
      {seats && <p class={seats.full ? 'msg warn' : 'msg info'}>المقاعد: {seats.text}</p>}
      <p class="msg ok" role="status">
        {p.notice}
      </p>
    </>
  );
}

/**
 * FR-06 (bank_admin): search, filter and page the bank's users; add, edit, disable, enable.
 * FR-23: export a user's data, erase a trainee.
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
    if (u) setNotice(`${text} ${u.fullName}.`);
    reload();
  };
  const toggle = async (u: User) => {
    const res = await setUserActive(u.id, !u.active);
    setNotice(
      res.ok ? `${res.value.active ? 'فُعّل' : 'عُطّل'} ${u.fullName}.` : adminErrorText(res.error),
    );
    reload();
  };
  const row = (u: User) =>
    editing === u.id ? (
      <li key={u.id}>
        <UserForm user={u} branches={branchList} onDone={(x) => done(x, 'حُفظ')} />
      </li>
    ) : (
      <UserCard
        key={u.id}
        user={u}
        onEdit={() => setEditing(u.id)}
        onToggle={() => void toggle(u)}
        onErased={(text) => {
          setNotice(text);
          reload();
        }}
      />
    );
  return (
    <div class="admin">
      <Notices seats={data?.seats} notice={notice} />
      <UserForm branches={branchList} onDone={(u) => done(u, 'أُضيف')} />
      <Filters f={filter} branches={branchList} onChange={setFilter} />
      <ListState
        loading={!data}
        error={error}
        empty={data && !data.items.length ? 'لا يوجد مستخدمون يطابقون البحث.' : null}
      />
      {data && data.items.length > 0 && (
        <ul class="items" aria-label="المستخدمون">
          {data.items.map(row)}
        </ul>
      )}
      {data && <Pager list={data} onPage={(offset) => setFilter({ ...filter, offset })} />}
    </div>
  );
}
