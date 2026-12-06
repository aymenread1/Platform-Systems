import { type Branch, branchInputSchema, type User } from '@beh/shared';
import { useState } from 'preact/hooks';
import { BRANCHES as T } from '../i18n/branches.ts';
import {
  archiveBranch,
  createBranch,
  loadBranches,
  loadUsers,
  NO_FILTER,
  setManagers,
  updateBranch,
} from '../lib/admin.ts';
import { adminErrorText, checkForm, FIELD_TEXT, orNull } from '../lib/form.ts';
import { fill } from '../lib/i18n.ts';
import { ErrorSummary, FormCard, ListState, TextField } from '../ui/form.tsx';
import { useLoad, useSubmit } from '../ui/use-admin.ts';
import '../styles/admin.css';

/** Add (no `branch`) or edit one branch: name and optional code. */
function BranchForm(p: { branch?: Branch; onDone: (b: Branch | null) => void }) {
  const [v, setV] = useState({ name: p.branch?.name ?? '', code: p.branch?.code ?? '' });
  const form = useSubmit();
  const prefix = p.branch ? 'be' : 'bn';
  const submit = async (e: Event) => {
    e.preventDefault();
    const text = { name: FIELD_TEXT.branchName, code: FIELD_TEXT.code };
    const checked = checkForm(branchInputSchema, { name: v.name, code: orNull(v.code) }, text);
    const id = p.branch?.id;
    const b = await form.run(checked, (body) => (id ? updateBranch(id, body) : createBranch(body)));
    if (!b) return;
    if (!p.branch) setV({ name: '', code: '' });
    p.onDone(b);
  };
  return (
    <FormCard
      title={p.branch ? fill(T.editName, { name: p.branch.name }) : T.addTitle}
      onSubmit={submit}
    >
      <ErrorSummary errors={form.errors} message={form.message} prefix={prefix} seq={form.seq} />
      <div class="grid2">
        <TextField
          id={`${prefix}-name`}
          label={T.nameLabel}
          value={v.name}
          error={form.errors.name}
          onInput={(name) => setV({ ...v, name })}
        />
        <TextField
          id={`${prefix}-code`}
          label={T.codeLabel}
          dir="ltr"
          value={v.code}
          error={form.errors.code}
          onInput={(code) => setV({ ...v, code })}
        />
      </div>
      <div class="row">
        <button type="submit" class="btn" aria-disabled={form.busy}>
          {p.branch ? T.save : T.addSubmit}
        </button>
        {p.branch && (
          <button type="button" class="btn ghost" onClick={() => p.onDone(null)}>
            {T.cancel}
          </button>
        )}
      </div>
    </FormCard>
  );
}

const loadManagers = () =>
  loadUsers({ ...NO_FILTER, role: 'manager', active: 'true' }, undefined, 100);

/** Choose the branch's managers among the bank's active managers (loaded when opened). */
function Managers(p: { branch: Branch; onDone: (b: Branch | null) => void }) {
  const [chosen, setChosen] = useState(new Set(p.branch.managers.map((m) => m.id)));
  const [error, setError] = useState('');
  const list = useLoad(loadManagers);
  const managers: readonly User[] = list.data?.items ?? [];
  const flip = (id: string) => {
    const next = new Set(chosen);
    if (!next.delete(id)) next.add(id);
    setChosen(next);
  };
  const save = async (e: Event) => {
    e.preventDefault();
    const res = await setManagers(p.branch.id, [...chosen]);
    if (res.ok) return p.onDone(res.value);
    if (res.error.kind !== 'unauthorized') setError(adminErrorText(res.error));
  };
  return (
    <FormCard title={fill(T.managersOf, { name: p.branch.name })} onSubmit={save}>
      <p class="msg err" role="alert">
        {error}
      </p>
      <ListState loading={!list.data} error={list.error} empty={null} />
      {list.data && managers.length === 0 && <p class="status">{T.noManagers}</p>}
      <fieldset class="checks">
        <legend>{T.assigned}</legend>
        {managers.map((m) => (
          <label key={m.id} class="check">
            <input type="checkbox" checked={chosen.has(m.id)} onChange={() => flip(m.id)} />
            {m.fullName}
          </label>
        ))}
      </fieldset>
      <div class="row">
        <button type="submit" class="btn">
          {T.saveManagers}
        </button>
        <button type="button" class="btn ghost" onClick={() => p.onDone(null)}>
          {T.cancel}
        </button>
      </div>
    </FormCard>
  );
}

type Mode = { id: string; kind: 'edit' | 'managers' } | null;

const managerList = (b: Branch) =>
  b.managers.length ? b.managers.map((m) => m.fullName).join(T.listSep) : T.nobody;

function BranchCard(p: { branch: Branch; onMode: (m: Mode) => void; onArchive: () => void }) {
  const b = p.branch;
  return (
    <li class="card item">
      <div class="item-main">
        <strong>{b.name}</strong>
        {b.code && (
          <bdi class="en muted" dir="ltr">
            {b.code}
          </bdi>
        )}
        <span class="pill">{fill(T.trainees, { n: b.trainees })}</span>
        <span class="muted">{fill(T.managersLine, { list: managerList(b) })}</span>
      </div>
      <div class="row">
        <button
          type="button"
          class="btn ghost"
          aria-label={fill(T.editName, { name: b.name })}
          onClick={() => p.onMode({ id: b.id, kind: 'edit' })}
        >
          {T.edit}
        </button>
        <button
          type="button"
          class="btn ghost"
          aria-label={fill(T.managersOf, { name: b.name })}
          onClick={() => p.onMode({ id: b.id, kind: 'managers' })}
        >
          {T.managers}
        </button>
        <button
          type="button"
          class="btn ghost"
          aria-label={fill(T.archiveName, { name: b.name })}
          onClick={p.onArchive}
        >
          {T.archive}
        </button>
      </div>
    </li>
  );
}

interface RowProps {
  branch: Branch;
  mode: 'edit' | 'managers' | null;
  onMode: (m: Mode) => void;
  onArchive: () => void;
  /** `text` is a notice template with {name}. */
  onDone: (b: Branch | null, text: string) => void;
}

/** One branch: its card, or its edit or managers form in place. */
function BranchRow(p: RowProps) {
  const b = p.branch;
  if (p.mode === null) return <BranchCard branch={b} onMode={p.onMode} onArchive={p.onArchive} />;
  return (
    <li>
      {p.mode === 'edit' ? (
        <BranchForm branch={b} onDone={(x) => p.onDone(x, T.saved)} />
      ) : (
        <Managers branch={b} onDone={(x) => p.onDone(x, T.managersSaved)} />
      )}
    </li>
  );
}

/** FR-05 (bank_admin): branches, add, edit, archive (kept for reports), assign managers. */
export function Branches() {
  const { data, error, reload } = useLoad(loadBranches);
  const [mode, setMode] = useState<Mode>(null);
  const [notice, setNotice] = useState('');
  const done = (b: Branch | null, text: string) => {
    setMode(null);
    if (b) setNotice(fill(text, { name: b.name }));
    void reload();
  };
  const archive = async (b: Branch) => {
    const res = await archiveBranch(b.id);
    setNotice(res.ok ? fill(T.archived, { name: b.name }) : adminErrorText(res.error));
    void reload();
  };
  const row = (b: Branch) => (
    <BranchRow
      key={b.id}
      branch={b}
      mode={mode?.id === b.id ? mode.kind : null}
      onMode={setMode}
      onArchive={() => void archive(b)}
      onDone={done}
    />
  );
  return (
    <div class="admin">
      <p class="msg ok" role="status">
        {notice}
      </p>
      <BranchForm onDone={(b) => done(b, T.added)} />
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
    </div>
  );
}
