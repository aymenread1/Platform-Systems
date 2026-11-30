import { IMPORT_COLUMNS, type ImportPreview, importTemplate } from '@beh/shared';
import { useEffect, useRef, useState } from 'preact/hooks';
import { pages, pageText } from '../lib/admin.ts';
import { adminErrorText } from '../lib/form.ts';
import {
  commitImport,
  loadImportPage,
  PREVIEW_PAGE,
  reasonsText,
  seatsAfter,
} from '../lib/imports.ts';
import { useUpload } from '../ui/use-upload.ts';
import '../styles/admin.css';
import '../styles/imports.css';

/** Saves the CSV template (UTF-8 with BOM, so Excel shows Arabic correctly). */
function downloadTemplate() {
  const url = URL.createObjectURL(new Blob([importTemplate()], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'users-template.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** What the file must look like, and the template. */
function Instructions() {
  return (
    <>
      <p class="muted">
        ملف CSV بترميز <bdi dir="ltr">UTF-8</bdi> أو ملف Excel بامتداد <bdi dir="ltr">xlsx</bdi>،
        حتى 5 ميغابايت و5,000 صف. الصف الأول عناوين الأعمدة:
      </p>
      <ul class="imp-cols" aria-label="الأعمدة المطلوبة">
        {IMPORT_COLUMNS.map((c) => (
          <li key={c}>
            <code>{c}</code>
          </li>
        ))}
      </ul>
      <p class="muted">
        الدور: <code>trainee</code> أو <code>manager</code> أو <code>bank_admin</code>. الفرع باسمه
        أو رمزه، ويُنشأ إن لم يوجد. الخلايا تُقرأ نصًا كما كُتبت، ولا تُنفَّذ أي صيغة.
      </p>
      <button type="button" class="btn ghost" onClick={downloadTemplate}>
        تنزيل القالب (CSV)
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
    if (!file) return setMessage('اختر ملفًا أولًا.');
    setMessage('');
    const out = await upload.run(file);
    if (out.ok) p.onPreview(out.value);
    else if (out.error?.kind !== 'unauthorized') setMessage(out.message);
  };
  return (
    <form class="card admin-form" onSubmit={submit} noValidate>
      <h3>رفع ملف المستخدمين</h3>
      <Instructions />
      <div class="field">
        <label for="imp-file">ملف المستخدمين (CSV أو XLSX)</label>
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
          <label for="imp-progress">جارٍ الرفع والفحص… {upload.progress}%</label>
          <progress id="imp-progress" max={100} value={upload.progress ?? 0} />
        </div>
      )}
      <button type="submit" class="btn" disabled={busy}>
        رفع ومعاينة
      </button>
    </form>
  );
}

function Counts({ p }: { p: ImportPreview }) {
  const left = seatsAfter(p);
  return (
    <div class="imp-counts">
      <p>
        <strong>{p.total}</strong> صفًا: <span class="pill ok">{p.valid} صالحًا</span>{' '}
        <span class={p.invalid ? 'pill warn' : 'pill'}>{p.invalid} بأخطاء</span>
      </p>
      <p class="muted">
        المقاعد: {p.seats.used} من {p.seats.limit} مستخدمة، وسيضيف الاستيراد {p.seats.needed} متدرّبًا
        نشطًا.
      </p>
      {left < 0 && (
        <p class="msg warn" role="alert">
          لا تكفي المقاعد: ينقص {-left}. لن يُستورد أي مستخدم حتى يُرفع الحد أو تُقلَّل الصفوف.
        </p>
      )}
      {p.newBranches.count > 0 && (
        <p class="muted">
          فروع جديدة ستُنشأ ({p.newBranches.count}): {p.newBranches.names.join('، ')}
        </p>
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
        الصفحة السابقة
      </button>
      <button
        type="button"
        class="btn ghost"
        disabled={!nav.next}
        onClick={() => onPage(offset + PREVIEW_PAGE)}
      >
        الصفحة التالية
      </button>
    </div>
  );
}

function ErrorTable({ p, onPage }: { p: ImportPreview; onPage: (offset: number) => void }) {
  const { items, offset, total } = p.errors;
  if (total === 0) return <p class="status">لا توجد أخطاء في الصفوف.</p>;
  return (
    <>
      <div class="table-wrap">
        <table class="imp-table">
          <caption>الصفوف المرفوضة ({pageText(offset, items.length, total)})</caption>
          <thead>
            <tr>
              <th scope="col">الصف</th>
              <th scope="col">الاسم</th>
              <th scope="col">البريد</th>
              <th scope="col">السبب</th>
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
        أُنشئ {v.result.created} مستخدمًا و{v.result.branches} فرعًا جديدًا.
      </p>
    );
  }
  return (
    <>
      <Counts p={v} />
      {v.status === 'expired' ? (
        <p class="msg warn">انتهت صلاحية هذه المعاينة. ارفع الملف من جديد.</p>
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
          عرض المستخدمين
        </a>
      )}
      {!done && v.status === 'pending' && (
        <button
          type="button"
          class="btn"
          disabled={p.busy || v.valid === 0 || seatsAfter(v) < 0}
          onClick={p.onCommit}
        >
          تأكيد استيراد {v.valid} مستخدمًا
        </button>
      )}
      <button type="button" class="btn ghost" onClick={p.onReset}>
        {done ? 'استيراد ملف آخر' : 'رفع ملف آخر'}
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
        {done ? 'اكتمل الاستيراد' : 'معاينة الاستيراد'}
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
