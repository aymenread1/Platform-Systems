import { CONTENT_KINDS, CONTENT_PARENT, type ContentKind, type ContentListItem } from '@beh/shared';
import { useCallback, useState } from 'preact/hooks';
import { CONTENT as T } from '../i18n/content.ts';
import { pages, pageText } from '../lib/admin.ts';
import {
  badges,
  KIND_TEXT,
  type ListFilter,
  listContent,
  PAGE,
  STATUS_TEXT,
} from '../lib/content.ts';
import { fill } from '../lib/i18n.ts';
import { ListState, SelectField } from '../ui/form.tsx';
import { useLoad } from '../ui/use-admin.ts';
import { ContentEditor } from './content-editor.tsx';
import '../styles/admin.css';
import '../styles/content.css';

const NO_FILTER: ListFilter = { status: '', parent: '', offset: 0 };
/** Child lists of a unit or scenario, labelled in the current language (read on render). */
function children(kind: ContentKind): ReadonlyArray<readonly [ContentKind, string]> {
  if (kind === 'unit') {
    return [
      ['phrase', T.phrases],
      ['quiz_q', T.quizQs],
    ];
  }
  return kind === 'scenario' ? [['step', T.steps]] : [];
}

/** Units or scenarios as [id, label] for the parent filter and the new-child form. */
function useParents(kind: ContentKind | undefined) {
  const load = useCallback(() => listContent(kind ?? 'unit', NO_FILTER, undefined, 100), [kind]);
  const { data } = useLoad(load);
  if (!kind) return [];
  return (data?.items ?? []).map((i) => [i.id, `${i.position}. ${i.label}`] as const);
}

function Row(p: {
  item: ContentListItem;
  kind: ContentKind;
  onEdit: () => void;
  onOpen: (child: ContentKind) => void;
}) {
  const label = p.item.label || '—';
  return (
    <li class="card item">
      <div class="item-main">
        <span class="muted">{p.item.position}.</span>
        <bdi class="ce-label">{label}</bdi>
        {badges(p.item).map((b) => (
          <span key={b.text} class={`pill ${b.tone}`}>
            {b.text}
          </span>
        ))}
      </div>
      <div class="row">
        <button
          type="button"
          class="btn ghost"
          onClick={p.onEdit}
          aria-label={fill(T.editName, { name: label })}
        >
          {T.edit}
        </button>
        {children(p.kind).map(([child, text]) => (
          <button
            key={child}
            type="button"
            class="btn ghost"
            onClick={() => p.onOpen(child)}
            aria-label={fill(T.childOf, { child: text, name: label })}
          >
            {text}
          </button>
        ))}
      </div>
    </li>
  );
}

function Filters(p: {
  kind: ContentKind;
  f: ListFilter;
  parents: ReadonlyArray<readonly [string, string]>;
  onKind: (k: ContentKind) => void;
  onFilter: (f: ListFilter) => void;
}) {
  const statuses = Object.entries(STATUS_TEXT) as Array<[string, string]>;
  return (
    <div class="filters">
      <SelectField
        id="cf-kind"
        label={T.kind}
        value={p.kind}
        onChange={(k) => p.onKind(k as ContentKind)}
        options={CONTENT_KINDS.map((k) => [k, KIND_TEXT[k]] as const)}
      />
      {CONTENT_PARENT[p.kind] && (
        <SelectField
          id="cf-parent"
          label={CONTENT_PARENT[p.kind] === 'unit' ? T.unit : T.scenario}
          value={p.f.parent}
          onChange={(parent) => p.onFilter({ ...p.f, parent, offset: 0 })}
          options={[['', T.all], ...p.parents]}
        />
      )}
      <SelectField
        id="cf-status"
        label={T.status}
        value={p.f.status}
        onChange={(s) => p.onFilter({ ...p.f, status: s as ListFilter['status'], offset: 0 })}
        options={[['', T.allStatuses], ...statuses]}
      />
    </div>
  );
}

function Pager(p: {
  f: ListFilter;
  shown: number;
  total: number;
  onPage: (f: ListFilter) => void;
}) {
  const pg = pages(p.f.offset, p.shown, p.total);
  const go = (offset: number) => p.onPage({ ...p.f, offset: Math.max(0, offset) });
  return (
    <div class="row pager">
      <button
        type="button"
        class="btn ghost"
        disabled={!pg.prev}
        onClick={() => go(p.f.offset - PAGE)}
      >
        {T.prev}
      </button>
      <span class="muted">{pageText(p.f.offset, p.shown, p.total)}</span>
      <button
        type="button"
        class="btn ghost"
        disabled={!pg.next}
        onClick={() => go(p.f.offset + PAGE)}
      >
        {T.next}
      </button>
    </div>
  );
}

/** The editor of the item being edited (null id: a new one), else the «add» button. */
function EditorOrAdd(p: {
  editing: { id: string | null } | null;
  kind: ContentKind;
  parents: ReadonlyArray<readonly [string, string]>;
  parentId: string;
  onDone: (text: string) => void;
  onAdd: () => void;
}) {
  if (!p.editing) {
    return (
      <button type="button" class="btn" onClick={p.onAdd}>
        {fill(T.addTo, { kind: KIND_TEXT[p.kind] })}
      </button>
    );
  }
  return (
    <ContentEditor
      key={p.editing.id ?? 'new'}
      kind={p.kind}
      id={p.editing.id}
      parents={p.parents}
      parentId={p.parentId}
      onDone={p.onDone}
    />
  );
}

/** The listed items of one kind, each with its edit and open-children actions. */
function Items(p: {
  items: ContentListItem[];
  kind: ContentKind;
  onEdit: (id: string) => void;
  onOpen: (child: ContentKind, parent: string) => void;
}) {
  if (p.items.length === 0) return null;
  return (
    <ul class="items" aria-label={KIND_TEXT[p.kind]}>
      {p.items.map((it) => (
        <Row
          key={it.id}
          item={it}
          kind={p.kind}
          onEdit={() => p.onEdit(it.id)}
          onOpen={(child) => p.onOpen(child, it.id)}
        />
      ))}
    </ul>
  );
}

/** FR-21 (platform_admin): kinds, the unit/scenario tree, items with their state, the editor. */
export function Content() {
  const [kind, setKind] = useState<ContentKind>('unit');
  const [f, setF] = useState<ListFilter>(NO_FILTER);
  const [editing, setEditing] = useState<{ id: string | null } | null>(null);
  const [notice, setNotice] = useState('');
  const parents = useParents(CONTENT_PARENT[kind]);
  const load = useCallback(() => listContent(kind, f), [kind, f]);
  const { data, error, reload } = useLoad(load);
  const open = (k: ContentKind, filter: ListFilter) => {
    setKind(k);
    setF(filter);
    setEditing(null);
  };
  const done = (text: string) => {
    setEditing(null);
    setNotice(text);
    void reload();
  };
  const items = data?.items ?? [];
  return (
    <div class="admin">
      <p class="msg ok" role="status">
        {notice}
      </p>
      <Filters
        kind={kind}
        f={f}
        parents={parents}
        onKind={(k) => open(k, NO_FILTER)}
        onFilter={setF}
      />
      <EditorOrAdd
        editing={editing}
        kind={kind}
        parents={parents}
        parentId={f.parent}
        onDone={done}
        onAdd={() => setEditing({ id: null })}
      />
      <ListState loading={!data} error={error} empty={data && !items.length ? T.empty : null} />
      <Items
        items={items}
        kind={kind}
        onEdit={(id) => setEditing({ id })}
        onOpen={(child, parent) => open(child, { ...NO_FILTER, parent })}
      />
      <Pager f={f} shown={items.length} total={data?.total ?? 0} onPage={setF} />
    </div>
  );
}
