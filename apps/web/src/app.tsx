import { healthResponseSchema } from '@beh/shared';
import { useCallback, useEffect, useState } from 'preact/hooks';

type State = 'loading' | 'ok' | 'error';

async function fetchHealth(): Promise<boolean> {
  try {
    const res = await fetch('/api/v1/health');
    return res.ok && healthResponseSchema.safeParse(await res.json()).success;
  } catch {
    return false;
  }
}

export function App() {
  const [state, setState] = useState<State>('loading');

  const check = useCallback(() => {
    setState('loading');
    void fetchHealth().then((ok) => setState(ok ? 'ok' : 'error'));
  }, []);
  useEffect(check, [check]);

  return (
    <>
      <header class="top">
        <div class="wrap">
          <h1 class="brand">Banking English Hub</h1>
        </div>
      </header>
      <main class="wrap">
        <section class="card" aria-labelledby="health-title">
          <h2 id="health-title">حالة النظام</h2>
          <p role="status" aria-live="polite" class={`status ${state}`}>
            {state === 'loading' && 'جارٍ الفحص…'}
            {state === 'ok' && 'متصل بقاعدة البيانات'}
            {state === 'error' && 'تعذّر الاتصال بالخادم'}
          </p>
          {state === 'error' && (
            <button type="button" class="btn" onClick={check}>
              إعادة المحاولة
            </button>
          )}
        </section>
      </main>
    </>
  );
}
