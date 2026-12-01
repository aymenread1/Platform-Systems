import type { Home as HomeData } from '@beh/shared';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { HOME } from '../i18n/home.ts';
import { errorText } from '../lib/auth.ts';
import { completionText, loadHome, stepView } from '../lib/home.ts';
import { fill } from '../lib/i18n.ts';
import { canSpeak, speak } from '../lib/speech.ts';
import { Ring } from '../ui/ring.tsx';
import '../styles/placement.css';
import '../styles/units.css';
import '../styles/home.css';

type State =
  | { phase: 'loading' }
  | { phase: 'error'; text: string }
  | { phase: 'ready'; home: HomeData };

function Level({ level }: { level: HomeData['level'] }) {
  return (
    <section class="card kpi" aria-label={HOME.levelLabel}>
      <div class="n en">{level ? level.level : '—'}</div>
      <div class="l">{level ? fill(HOME.levelScore, { score: level.score }) : HOME.levelNone}</div>
    </section>
  );
}

function NextStep({ home }: { home: HomeData }) {
  const step = stepView(home.next);
  return (
    <section class="card home-next" aria-labelledby="home-next-h">
      <Ring percent={home.completion.percent} />
      <div class="home-next-body">
        <h3 id="home-next-h">{HOME.nextStep}</h3>
        <p class="note">{completionText(home.completion)}</p>
        <p>
          {step.text}{' '}
          {step.en && (
            <span class="en" lang="en">
              {step.en}
            </span>
          )}
        </p>
        <a class="btn" href={step.href}>
          {step.button}
        </a>
      </div>
    </section>
  );
}

function PhraseOfDay({ phrase }: { phrase: HomeData['phraseOfDay'] }) {
  return (
    <section class="card hl" aria-labelledby="home-pod-h">
      <div class="home-pod-head">
        <h3 id="home-pod-h">{HOME.phraseOfDay}</h3>
        {phrase && canSpeak(window) && (
          <button
            type="button"
            class="say"
            aria-label={fill(HOME.listen, { text: phrase.en })}
            onClick={() => speak(window, phrase.en)}
          >
            <span aria-hidden="true">▶</span>
          </button>
        )}
      </div>
      {phrase ? (
        <>
          <p class="en home-pod-en" lang="en">
            {phrase.en}
          </p>
          <p class="note">{phrase.ar}</p>
        </>
      ) : (
        <p class="note">{HOME.noPhrases}</p>
      )}
    </section>
  );
}

/** FR-14: level, completion, the suggested next step and the phrase of the day. */
export function Home() {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const load = useCallback(async () => {
    setState({ phase: 'loading' });
    const res = await loadHome();
    if (res.ok) return setState({ phase: 'ready', home: res.value });
    if (res.error.kind !== 'unauthorized') setState({ phase: 'error', text: errorText(res.error) });
  }, []);
  useEffect(() => void load(), [load]);

  if (state.phase === 'loading') {
    return (
      <p class="status" role="status" aria-live="polite">
        {HOME.loading}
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
          {HOME.retry}
        </button>
      </div>
    );
  }
  const { home } = state;
  return (
    <>
      <p class="lede">{HOME.lede}</p>
      <div class="home-grid">
        <Level level={home.level} />
        <NextStep home={home} />
        <PhraseOfDay phrase={home.phraseOfDay} />
      </div>
    </>
  );
}
