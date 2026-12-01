import { PREVIEW as T } from '../i18n/content.ts';
import type { ContentDetail } from '../lib/content.ts';
import { fill } from '../lib/i18n.ts';

// T-23 / FR-21: the learner's view of one saved version, from the server's toPublic projection
// (no correct answer, weight, grade or feedback ever reaches this pane).

const s = (v: unknown) => (typeof v === 'string' ? v : '');

function Options({ options }: { options: unknown }) {
  const list = Array.isArray(options) ? options : [];
  return (
    <ul class="ce-pv-opts">
      {list.map((o, i) => (
        // by position: two options may share a text
        <li key={i} class="opt en" lang="en" dir="ltr">
          {typeof o === 'string' ? o : s((o as { text?: unknown }).text)}
        </li>
      ))}
    </ul>
  );
}

function Body({ d }: { d: ContentDetail }) {
  const p = d.preview ?? {};
  switch (d.kind) {
    case 'quiz_q':
    case 'placement_q':
    case 'final_q':
      return (
        <>
          {s(p.listen) && <p class="muted">{T.hasListening}</p>}
          <p class="en ce-pv-q" lang="en" dir="ltr">
            {s(p.text)}
          </p>
          <Options options={p.options} />
        </>
      );
    case 'step':
      return (
        <>
          <p class="en ce-pv-q" lang="en" dir="ltr">
            «{s(p.prompt)}»
          </p>
          <Options options={p.options} />
        </>
      );
    case 'phrase':
      return (
        <>
          <p class="en ce-pv-q" lang="en" dir="ltr">
            {s(p.en)}
          </p>
          <p lang="ar" dir="rtl">
            {s(p.ar)}
          </p>
        </>
      );
    case 'term':
      return (
        <>
          <p class="en ce-pv-q" lang="en" dir="ltr">
            {s(p.term)} — {s(p.definition)}
          </p>
          <p lang="ar" dir="rtl">
            {s(p.ar)}
          </p>
        </>
      );
    default:
      return (
        <>
          <p class="ce-pv-q" lang="ar" dir="rtl">
            {s(p.title_ar)}
          </p>
          <p class="en muted" lang="en" dir="ltr">
            {s(p.title_en)}
            {s(p.level) && ` · ${s(p.level)}`}
          </p>
          {s(p.objectives_ar) && (
            <p lang="ar" dir="rtl">
              {s(p.objectives_ar)}
            </p>
          )}
        </>
      );
  }
}

/** «معاينة كما يراها المتدرّب» of the version shown; invalid stored bodies say so. */
export function ContentPreview({ d, dirty }: { d: ContentDetail; dirty: boolean }) {
  return (
    <section class="card ce-preview" aria-labelledby="ce-pv-h">
      <h3 id="ce-pv-h">{fill(T.title, { v: d.version })}</h3>
      {dirty && <p class="msg warn">{T.unsaved}</p>}
      {d.preview ? <Body d={d} /> : <p class="msg err">{T.invalid}</p>}
    </section>
  );
}
