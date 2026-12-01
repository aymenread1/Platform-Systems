import { CONTENT_PARENT, type ContentKind } from '@beh/shared';
import { useEffect, useRef, useState } from 'preact/hooks';
import { CONTENT, EDITOR as T } from '../i18n/content.ts';
import type { Outcome } from '../lib/auth.ts';
import {
  archiveContent,
  type ContentDetail,
  checkBody,
  contentErrorText,
  createContent,
  deleteDraft,
  getContent,
  KIND_TEXT,
  publishContent,
  STATUS_TEXT,
  saveContent,
} from '../lib/content.ts';
import { type Draft, emptyDraft, toBody, toDraft } from '../lib/content-form.ts';
import type { FieldErrors } from '../lib/form.ts';
import { fill } from '../lib/i18n.ts';
import { ErrorSummary, SelectField } from '../ui/form.tsx';
import { ContentFields } from './content-fields.tsx';
import { ContentPreview } from './content-preview.tsx';

export interface EditorProps {
  kind: ContentKind;
  /** null: a new item. */
  id: string | null;
  /** Units or scenarios a new child may go under ([id, label]). */
  parents: ReadonlyArray<readonly [string, string]>;
  parentId: string;
  /** Closes the editor; `notice` is announced and the list reloaded. */
  onDone: (notice: string) => void;
}

type Confirmable = 'publish' | 'archive' | 'delete';
/** [explanation, confirm label] of an action, in the current language (read on render). */
function confirmText(what: Confirmable): [string, string] {
  if (what === 'publish') return [T.publishText, T.publishLabel];
  if (what === 'archive') return [T.archiveText, T.archiveLabel];
  return [T.deleteText, T.deleteLabel];
}

/** Inline confirmation of an irreversible action; its confirm button takes focus. */
function Confirm(p: { what: Confirmable; busy: boolean; onYes: () => void; onNo: () => void }) {
  const yes = useRef<HTMLButtonElement>(null);
  useEffect(() => yes.current?.focus(), []);
  const [text, label] = confirmText(p.what);
  return (
    <fieldset class="msg warn ce-confirm">
      <legend>{label}</legend>
      <p>{text}</p>
      <div class="row">
        <button ref={yes} type="button" class="btn" aria-disabled={p.busy} onClick={p.onYes}>
          {label}
        </button>
        <button type="button" class="btn ghost" onClick={p.onNo}>
          {T.cancel}
        </button>
      </div>
    </fieldset>
  );
}

/** Loads the item (newest version) and keeps the form, the detail and the errors together. */
function useEditor(p: EditorProps) {
  const [detail, setDetail] = useState<ContentDetail | null>(null);
  const [draft, setDraftState] = useState<Draft>(() => emptyDraft(p.kind));
  const [dirty, setDirty] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [seq, setSeq] = useState(0);
  const show = (d: ContentDetail, form = true) => {
    setDetail(d);
    if (form) setDraftState(toDraft(p.kind, d.body));
    setDirty(false);
  };
  useEffect(() => {
    if (!p.id) return;
    void getContent(p.kind, p.id).then((r) =>
      r.ok ? show(r.value) : setMessage(contentErrorText(r.error)),
    );
  }, [p.kind, p.id]);
  const run = async <T,>(send: () => Promise<Outcome<T>>): Promise<T | null> => {
    if (busy) return null;
    setBusy(true);
    setMessage('');
    const r = await send();
    setBusy(false);
    setSeq((n) => n + 1);
    if (r.ok) return r.value;
    if (r.error.kind !== 'unauthorized') setMessage(contentErrorText(r.error));
    return null;
  };
  const setDraft = (d: Draft) => {
    setDraftState(d);
    setDirty(true);
  };
  return {
    detail,
    draft,
    dirty,
    errors,
    setErrors,
    message,
    busy,
    seq,
    setSeq,
    show,
    run,
    setDraft,
  };
}

function Versions(p: { d: ContentDetail; onPick: (v: number) => void }) {
  return (
    <SelectField
      id="ce-version"
      label={T.versionShown}
      value={String(p.d.version)}
      onChange={(v) => p.onPick(Number(v))}
      options={p.d.versions.map(
        (v) =>
          [
            String(v.version),
            fill(T.versionOption, { v: v.version, status: STATUS_TEXT[v.status] }),
          ] as const,
      )}
    />
  );
}

type Editor = ReturnType<typeof useEditor>;

/** Save (create or update the draft), publish / archive / delete, and showing an older version. */
function useActions(p: EditorProps, e: Editor, parent: string) {
  const save = async (ev: Event) => {
    ev.preventDefault();
    const checked = checkBody(p.kind, toBody(p.kind, e.draft));
    e.setSeq((n) => n + 1);
    e.setErrors(checked.ok ? {} : checked.errors);
    if (!checked.ok) return;
    const id = e.detail?.id;
    const parentId = CONTENT_PARENT[p.kind] ? parent : null;
    const out = await e.run(() =>
      id ? saveContent(p.kind, id, checked.value) : createContent(p.kind, parentId, checked.value),
    );
    if (out) e.show(out);
  };
  const act = async (what: Confirmable) => {
    const d = e.detail as ContentDetail;
    if (what === 'delete') {
      const ok = await e.run(() => deleteDraft(p.kind, d.id));
      if (ok !== null) p.onDone(fill(T.deleted, { v: d.version }));
      return;
    }
    const out = await e.run(() =>
      what === 'publish' ? publishContent(d.id, d.version) : archiveContent(p.kind, d.id),
    );
    if (out) p.onDone(what === 'publish' ? fill(T.published, { v: out.version }) : T.archived);
  };
  const pick = async (v: number) => {
    const out = await e.run(() => getContent(p.kind, (e.detail as ContentDetail).id, v));
    if (out) e.show(out, false);
  };
  return { save, act, pick };
}

/** Versions, the learner preview, and the actions the newest version allows. */
function Side(p: { e: Editor; act: (w: Confirmable) => Promise<void>; pick: (v: number) => void }) {
  const [confirm, setConfirm] = useState<Confirmable | null>(null);
  const d = p.e.detail as ContentDetail;
  const latest = d.versions[0];
  const canPublish = latest?.status === 'draft' && d.version === latest.version;
  return (
    <div class="ce-side">
      <Versions d={d} onPick={p.pick} />
      <ContentPreview d={d} dirty={p.e.dirty} />
      <div class="row">
        {canPublish && (
          <>
            <button type="button" class="btn" onClick={() => setConfirm('publish')}>
              {fill(T.publish, { v: latest.version })}
            </button>
            <button type="button" class="btn ghost" onClick={() => setConfirm('delete')}>
              {T.deleteDraft}
            </button>
          </>
        )}
        {latest?.status !== 'archived' && (
          <button type="button" class="btn ghost" onClick={() => setConfirm('archive')}>
            {T.archive}
          </button>
        )}
      </div>
      {confirm && (
        <Confirm
          what={confirm}
          busy={p.e.busy}
          onYes={() => void p.act(confirm).then(() => setConfirm(null))}
          onNo={() => setConfirm(null)}
        />
      )}
    </div>
  );
}

/** FR-21 editor of one item: fields, save as draft, learner preview, publish / archive / delete. */
export function ContentEditor(p: EditorProps) {
  const e = useEditor(p);
  const [parent, setParent] = useState(p.parentId || (p.parents[0]?.[0] ?? ''));
  const { save, act, pick } = useActions(p, e, parent);
  const published = e.detail?.versions[0]?.status === 'published';
  return (
    <div class="ce-editor">
      <form class="card admin-form" onSubmit={save} noValidate>
        <h3>{fill(e.detail ? T.editTitle : T.addTitle, { kind: KIND_TEXT[p.kind] })}</h3>
        <ErrorSummary errors={e.errors} message={e.message} prefix="ce" seq={e.seq} />
        {!e.detail && CONTENT_PARENT[p.kind] && (
          <SelectField
            id="ce-parent"
            label={CONTENT_PARENT[p.kind] === 'unit' ? CONTENT.unit : CONTENT.scenario}
            value={parent}
            onChange={setParent}
            options={p.parents}
          />
        )}
        <ContentFields kind={p.kind} d={e.draft} errors={e.errors} set={e.setDraft} />
        <div class="row">
          <button type="submit" class="btn" aria-disabled={e.busy}>
            {published ? T.saveNewVersion : T.saveDraft}
          </button>
          <button type="button" class="btn ghost" onClick={() => p.onDone('')}>
            {T.close}
          </button>
        </div>
      </form>
      {e.detail && <Side e={e} act={act} pick={(v) => void pick(v)} />}
    </div>
  );
}
