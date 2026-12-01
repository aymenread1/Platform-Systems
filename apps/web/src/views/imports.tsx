import { IMPORT_COLUMNS, type ImportPreview } from '@beh/shared';
import { useEffect, useRef, useState } from 'preact/hooks';
import { IMPORTS as T } from '../i18n/imports.ts';
import { pages, pageText } from '../lib/admin.ts';
import { adminErrorText } from '../lib/form.ts';
import { fill } from '../lib/i18n.ts';
import {
  commitImport,
  loadImportPage,
  PREVIEW_PAGE,
  reasonsText,
  seatsAfter,
} from '../lib/imports.ts';
import { Fill } from '../ui/form.tsx';
import { downloadTemplate, useUpload } from '../ui/use-upload.ts';
import '../styles/admin.css';
import '../styles/imports.css';

const code = (s: string) => <code>{s}</code>;

/** What the file must look like, and the template. */
function Instructions() {
  return (
    <>
      <p class="muted">
        <Fill
          text={T.format}
          vars={{ utf8: <bdi dir="ltr">UTF-8</bdi>, xlsx: <bdi dir="ltr">xlsx</bdi> }}
        />
      </p>
      <ul class="imp-cols" aria-label={T.columns}>
        {IMPORT_COLUMNS.map((c) => (
          <li key={c}>
            <code>{c}</code>
          </li>
        ))}
      </ul>
      <p class="muted">
        <Fill
          text={T.roles}
          vars={{ trainee: code('trainee'), manager: code('manager'), admin: code('bank_admin') }}
        />
      </p>
      <button type="button" class="btn ghost" onClick={downloadTemplate}>
        {T.template}
      </button>
    </>
  );
}

function UploadCard(p: { onPreview: (v: ImportPreview) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [message, setMessage] = useState('');
  const upload = useUpload();
  const busy = upload.progress !== null;
  const submit = async (e: Event) => {
    e.preventDefault();
    if (busy) return;
    if (!file) return setMessage(T.chooseFile);
    setMessage('');
    const out = await upload.run(file);
    if (out.ok) p.onPreview(out.value);
    else if (out.error?.kind !== 'unauthorized') setMessage(out.message);
  };
  return (
    <form class="card admin-form" onSubmit={submit} noValidate>
      <h3>{T.uploadTitle}</h3>
      <Instructions />
      <div class="field">
        <label for="imp-file">{T.fileLabel}</label>
        <input
          id="imp-file"
          class="input"
          type="file"
          accept=".csv,.xlsx"
          aria-describedby={message ? 'imp-err' : undefined}
          onChange={(e) => setFile(e.currentTarget.files?.[0] ?? null)}
        />
      </div>
      {message && (
        <p id="imp-err" class="msg err" role="alert">
          {message}
        </p>
      )}
      {busy && (
        <div class="field" role="status">
          <label for="imp-progress">{fill(T.progress, { pct: upload.progress ?? 0 })}</label>
          <progress id="imp-progress" max={100} value={upload.progress ?? 0} />
        </div>
      )}
      <button type="submit" class="btn" disabled={busy}>
        {T.upload}
      </button>
    </form>
  );
}

function Counts({ p }: { p: ImportPreview }) {
  const left = seatsAfter(p);
  const names = p.newBranches.names.join(T.listSep);
  return (
    <div class="imp-counts">
      <p>
        <Fill text={T.rows} vars={{ total: <strong>{p.total}</strong> }} />{' '}
        <span class="pill ok">{fill(T.valid, { n: p.valid })}</span>{' '}
        <span class={p.invalid ? 'pill warn' : 'pill'}>{fill(T.invalid, { n: p.invalid })}</span>
      </p>
      <p class="muted">{fill(T.seats, p.seats)}</p>
      {left < 0 && (
        <p class="msg warn" role="alert">
          {fill(T.short, { n: -left })}
        </p>
      )}
      {p.newBranches.count > 0 && (
        <p class="muted">{fill(T.newBranches, { n: p.newBranches.count, names })}</p>
      )}
    </div>
  );
}

/** Previous / next page of refused rows; hidden when everything fits on one page. */
function Pager(p: {
  offset: number;
  shown: number;
  total: number;
  onPage: (offset: number) => void;
}) {
  const nav = pages(p.offset, p.shown, p.total);
  if (!nav.prev && !nav.next) return null;
  const { offset, onPage } = p;
  return (
    <div class="row pager">
      <button
        type="button"
        class="btn ghost"
        disabled={!nav.prev}
        onClick={() => onPage(Math.max(0, offset - PREVIEW_PAGE))}
      >
        {T.prevPage}
      </button>
      <button
        type="button"
        class="btn ghost"
        disabled={!nav.next}
        onClick={() => onPage(offset + PREVIEW_PAGE)}
      >
        {T.nextPage}
      </button>
    </div>
  );
}

function ErrorTable({ p, onPage }: { p: ImportPreview; onPage: (offset: number) => void }) {
  const { items, offset, total } = p.errors;
  if (total === 0) return <p class="status">{T.noErrors}</p>;
  return (
    <>
      <div class="table-wrap">
        <table class="imp-table">
          <caption>{fill(T.refused, { page: pageText(offset, items.length, total) })}</caption>
          <thead>
            <tr>
              {[T.colRow, T.colName, T.colEmail, T.colReason].map((c) => (
                <th key={c} scope="col">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {items.map((e) => (
              <tr key={e.row}>
                <td>{e.row}</td>
                <td>
                  <bdi>{e.fullName}</bdi>
                </td>
                <td>
                  <bdi dir="ltr">{e.email}</bdi>
                </td>
                <td>{reasonsText(e.reasons)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager offset={offset} shown={items.length} total={total} onPage={onPage} />
    </>
  );
}

/** The result once committed; else the counts and, while pending, the refused rows. */
function PreviewBody(p: { v: ImportPreview; onPage: (offset: number) => void }) {
  const v = p.v;
  if (v.status === 'committed' && v.result) {
    return (
      <p class="msg ok" role="status">
        {fill(T.created, { users: v.result.created, branches: v.result.branches })}
      </p>
    );
  }
  return (
    <>
      <Counts p={v} />
      {v.status === 'expired' ? (
        <p class="msg warn">{T.expired}</p>
      ) : (
        <ErrorTable p={v} onPage={p.onPage} />
      )}
    </>
  );
}

/** Show the users / confirm (while pending and possible) / start again. */
function Actions(p: {
  v: ImportPreview;
  busy: boolean;
  onCommit: () => void;
  onReset: () => void;
}) {
  const v = p.v;
  const done = v.status === 'committed';
  return (
    <div class="row">
      {done && (
        <a class="btn" href="#/users">
          {T.showUsers}
        </a>
      )}
      {!done && v.status === 'pending' && (
        <button
          type="button"
          class="btn"
          disabled={p.busy || v.valid === 0 || seatsAfter(v) < 0}
          onClick={p.onCommit}
        >
          {fill(T.confirm, { n: v.valid })}
        </button>
      )}
      <button type="button" class="btn ghost" onClick={p.onReset}>
        {done ? T.importAnother : T.uploadAnother}
      </button>
    </div>
  );
}

function PreviewCard(p: {
  preview: ImportPreview;
  onChange: (v: ImportPreview) => void;
  onReset: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const v = p.preview;
  useEffect(() => heading.current?.focus(), [v.id, v.status]);
  const run = async (send: () => ReturnType<typeof commitImport>) => {
    if (busy) return;
    setBusy(true);
    setMessage('');
    const res = await send();
    setBusy(false);
    if (res.ok) p.onChange(res.value);
    else if (res.error.kind !== 'unauthorized') setMessage(adminErrorText(res.error));
  };
  const done = v.status === 'committed';
  return (
    <section class="card admin-form" aria-labelledby="imp-preview-h">
      <h3 id="imp-preview-h" ref={heading} tabIndex={-1}>
        {done ? T.doneTitle : T.previewTitle}
      </h3>
      <PreviewBody v={v} onPage={(offset) => run(() => loadImportPage(v.id, offset))} />
      {message && (
        <p class="msg err" role="alert">
          {message}
        </p>
      )}
      <Actions
        v={v}
        busy={busy}
        onCommit={() => run(() => commitImport(v.id))}
        onReset={p.onReset}
      />
    </section>
  );
}

/** FR-07 «الاستيراد»: upload, preview (counts, rejected rows by page), confirm, result. */
export function Imports() {
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  return (
    <div class="admin">
      {preview ? (
        <PreviewCard preview={preview} onChange={setPreview} onReset={() => setPreview(null)} />
      ) : (
        <UploadCard onPreview={setPreview} />
      )}
    </div>
  );
}
