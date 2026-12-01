import type { PhraseHit, PhraseList } from '@beh/shared';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { PHRASES as T } from '../i18n/phrases.ts';
import { errorText } from '../lib/auth.ts';
import { fill } from '../lib/i18n.ts';
import { COPY_TEXT, copyText, countText, loadPhrases, SEARCH_DELAY_MS } from '../lib/phrases.ts';
import { canSpeak, speak } from '../lib/speech.ts';
import { unitNumber } from '../lib/units.ts';
import '../styles/units.css';
import '../styles/phrases.css';

type Unit = PhraseList['units'][number];

interface RowProps {
  hit: PhraseHit;
  unit: Unit | undefined;
  onCopy: (text: string) => void;
}

function Row({ hit, unit, onCopy }: RowProps) {
  return (
    <li class="phrase">
      {canSpeak(window) && (
        <button
          type="button"
          class="say"
          aria-label={fill(T.listen, { text: hit.en })}
          onClick={() => speak(window, hit.en)}
        >
          <span aria-hidden="true">▶</span>
        </button>
      )}
      <div class="t">
        <span class="en" lang="en">
          {hit.en}
        </span>
        <span class="ar">{hit.ar}</span>
        {unit && <span class="ph-unit">{unit.title_ar}</span>}
      </div>
      <button
        type="button"
        class="btn ghost ph-copy"
        aria-label={fill(T.copyLabel, { text: hit.en })}
        onClick={() => onCopy(hit.en)}
      >
        {T.copy}
      </button>
    </li>
  );
}

interface Query {
  q: string;
  unit: string;
}

/** Runs the search after a pause; an answer to an older search never replaces a newer one. */
function useSearch(query: Query) {
  const [data, setData] = useState<PhraseList | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const seq = useRef(0);
  const first = useRef(true);
  const run = useCallback(async () => {
    const mine = ++seq.current;
    setBusy(true);
    const res = await loadPhrases(query.q, query.unit);
    if (mine !== seq.current) return;
    setBusy(false);
    if (res.ok) {
      setError('');
      return setData(res.value);
    }
    if (res.error.kind !== 'unauthorized') setError(errorText(res.error));
  }, [query.q, query.unit]);
  useEffect(() => {
    const wait = first.current ? 0 : SEARCH_DELAY_MS;
    first.current = false;
    const timer = setTimeout(() => void run(), wait);
    return () => clearTimeout(timer);
  }, [run]);
  return { data, error, busy, retry: () => void run() };
}

interface FiltersProps {
  query: Query;
  units: readonly Unit[];
  onChange: (q: Query) => void;
}

function Filters({ query, units, onChange }: FiltersProps) {
  return (
    <div class="ph-filters">
      <div class="field">
        <label for="ph-q">{T.search}</label>
        <input
          id="ph-q"
          class="input"
          type="search"
          dir="auto"
          autocomplete="off"
          placeholder={T.placeholder}
          value={query.q}
          onInput={(e) => onChange({ ...query, q: e.currentTarget.value })}
        />
      </div>
      <div class="field">
        <label for="ph-unit">{T.unit}</label>
        <select
          id="ph-unit"
          class="input"
          value={query.unit}
          onChange={(e) => onChange({ ...query, unit: e.currentTarget.value })}
        >
          <option value="">{T.allUnits}</option>
          {units.map((u, i) => (
            <option key={u.id} value={u.id}>
              {unitNumber(i + 1)}. {u.title_en}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

/** FR-12 / FR-13: the phrase bank — search in Arabic or English, filter by unit, copy, listen. */
export function Phrases() {
  const [query, setQuery] = useState<Query>({ q: '', unit: '' });
  const [copied, setCopied] = useState('');
  const { data, error, busy, retry } = useSearch(query);
  const units = new Map((data?.units ?? []).map((u) => [u.id, u]));
  const copy = async (text: string) => setCopied(COPY_TEXT[await copyText(navigator, text)]);

  return (
    <>
      <p class="lede">{T.lede}</p>
      <Filters query={query} units={data?.units ?? []} onChange={setQuery} />
      {error && (
        <div class="card">
          <p class="status error" role="alert">
            {error}
          </p>
          <button type="button" class="btn" onClick={retry}>
            {T.retry}
          </button>
        </div>
      )}
      <p class="note ph-count" role="status" aria-live="polite">
        {data && !busy ? countText(data.phrases.length) : T.searching}
      </p>
      <p class="msg ok" role="status">
        {copied}
      </p>
      {data && (
        <section class="card" aria-label={T.results} aria-busy={busy}>
          <ul class="un-phrases">
            {data.phrases.map((hit) => (
              <Row
                key={hit.id}
                hit={hit}
                unit={units.get(hit.unitId)}
                onCopy={(t) => void copy(t)}
              />
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
