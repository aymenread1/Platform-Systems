import type { VocabCard, VocabView } from '@beh/shared';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { errorText } from '../lib/auth.ts';
import { canSpeak, speak } from '../lib/placement.ts';
import {
  applyRating,
  BOX_LABELS,
  boxCounts,
  currentCard,
  loadVocab,
  masteredCount,
  rateTerm,
} from '../lib/vocab.ts';
import '../styles/placement.css';
import '../styles/units.css';
import '../styles/vocab.css';

type State =
  | { phase: 'loading' }
  | { phase: 'error'; text: string }
  | { phase: 'ready'; view: VocabView };

function Boxes({ cards }: { cards: readonly VocabCard[] }) {
  const counts = boxCounts(cards);
  return (
    <ul class="vc-boxes" aria-label="تقدّمك حسب الصندوق">
      {BOX_LABELS.map((label, box) => (
        <li key={label} class={`vc-box b${box}`}>
          <span class="vc-n en">{counts[box]}</span>
          <span class="vc-l">{label}</span>
        </li>
      ))}
    </ul>
  );
}

function Flash({
  card,
  flipped,
  onFlip,
}: {
  card: VocabCard;
  flipped: boolean;
  onFlip: () => void;
}) {
  return (
    <button
      type="button"
      class={`flash ${flipped ? 'flip' : ''}`}
      aria-pressed={flipped}
      onClick={onFlip}
    >
      <span class="in">
        <span class="face front" aria-hidden={flipped}>
          <span class="term en" lang="en">
            {card.term}
          </span>
          <span class="note">اضغط لرؤية المعنى</span>
        </span>
        <span class="face back" aria-hidden={!flipped}>
          <span class="term en small" lang="en">
            {card.term}
          </span>
          <span class="vc-ar">{card.ar}</span>
          <span class="en vc-def" lang="en">
            {card.definition}
          </span>
        </span>
      </span>
    </button>
  );
}

interface ActionsProps {
  card: VocabCard;
  busy: boolean;
  onRate: (known: boolean) => void;
}

function Actions({ card, busy, onRate }: ActionsProps) {
  return (
    <div class="vc-actions">
      {canSpeak(window) && (
        <button
          type="button"
          class="say"
          aria-label={`استمع: ${card.term}`}
          onClick={() => speak(window, `${card.term}. ${card.definition}`)}
        >
          <span aria-hidden="true">▶</span>
        </button>
      )}
      <button type="button" class="btn ghost" disabled={busy} onClick={() => onRate(false)}>
        لا أعرفها
      </button>
      <button type="button" class="btn" disabled={busy} onClick={() => onRate(true)}>
        أعرفها
      </button>
    </div>
  );
}

function Deck({ view, onRated }: { view: VocabView; onRated: (v: VocabView) => void }) {
  const [flipped, setFlipped] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const current = currentCard(view);
  if (!current) return <p class="status">لا توجد مفردات منشورة حاليًا.</p>;
  const { card, place } = current;

  const rate = async (known: boolean) => {
    if (busy) return;
    setBusy(true);
    setError('');
    const res = await rateTerm(card.id, known);
    setBusy(false);
    if (res.ok) {
      setFlipped(false);
      return onRated(applyRating(view, res.value));
    }
    if (res.error.kind !== 'unauthorized') setError(errorText(res.error));
  };

  return (
    <>
      <div class="vc-head">
        <span class="pill p-lav">
          بطاقة {place} من {view.cards.length}
        </span>
        <span class="note">تتقن {masteredCount(view.cards)} مصطلحًا</span>
      </div>
      <Flash key={card.id} card={card} flipped={flipped} onFlip={() => setFlipped(!flipped)} />
      <Actions card={card} busy={busy} onRate={(known) => void rate(known)} />
      <p class="note vc-level" role="status">
        مستوى هذه البطاقة: {BOX_LABELS[card.box]}
      </p>
      <p class="msg err" role="alert">
        {error}
      </p>
      <Boxes cards={view.cards} />
    </>
  );
}

/** FR-10: flashcards — flip, listen, «أعرفها» / «لا أعرفها», boxes kept on the server. */
export function Vocab() {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const load = useCallback(async () => {
    setState({ phase: 'loading' });
    const res = await loadVocab();
    if (res.ok) return setState({ phase: 'ready', view: res.value });
    if (res.error.kind !== 'unauthorized') setState({ phase: 'error', text: errorText(res.error) });
  }, []);
  useEffect(() => void load(), [load]);

  if (state.phase === 'loading') {
    return (
      <p class="status" role="status" aria-live="polite">
        جارٍ تحميل المفردات…
      </p>
    );
  }
  if (state.phase === 'error') {
    return (
      <div class="card">
        <p class="status error" role="alert">
          {state.text}
        </p>
        <button type="button" class="btn" onClick={() => void load()}>
          إعادة المحاولة
        </button>
      </div>
    );
  }
  return (
    <>
      <p class="lede">
        قاموس مصرفي ثنائي اللغة. اضغط البطاقة لقلبها، ثم قيّم معرفتك؛ تعود البطاقات الصعبة أكثر من
        غيرها، وتُحفظ صناديقك على الخادم فتظهر نفسها على أي جهاز.
      </p>
      <Deck view={state.view} onRated={(view) => setState({ phase: 'ready', view })} />
    </>
  );
}
