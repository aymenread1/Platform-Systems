import { useCallback, useEffect, useState } from 'preact/hooks';
import { remainingSeconds } from '../lib/countdown.ts';

/** Seconds left on a deadline, ticking once a second; `start(s)` sets a new deadline. */
export function useCountdown(): [number, (seconds: number) => void] {
  const [deadline, setDeadline] = useState(0);
  const [left, setLeft] = useState(0);

  useEffect(() => {
    if (deadline === 0) return;
    const tick = () => {
      const s = remainingSeconds(deadline, Date.now());
      setLeft(s);
      if (s === 0) setDeadline(0);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [deadline]);

  const start = useCallback((seconds: number) => setDeadline(Date.now() + seconds * 1000), []);
  return [left, start];
}
