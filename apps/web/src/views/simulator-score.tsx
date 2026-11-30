import type { ScenarioResult } from '@beh/shared';
import { useEffect, useRef } from 'preact/hooks';
import { verdict } from '../lib/scenarios.ts';
import { Ring } from '../ui/ring.tsx';

/** FR-11: the server's score of a finished run, with «إعادة الموقف» and «موقف آخر». */
export function Score({
  result,
  onAgain,
  onClose,
}: {
  result: ScenarioResult;
  onAgain: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => ref.current?.focus(), [result.id]);
  return (
    <div class="card hl sim-result">
      <Ring percent={result.percent} />
      <div>
        <h3 ref={ref} tabIndex={-1}>
          نتيجتك في الموقف:{' '}
          <span class="en" dir="ltr">
            {result.percent}%
          </span>
        </h3>
        <p class="note">
          {result.points} من {result.maxPoints} نقاط. {verdict(result.percent)}
        </p>
        <div class="sim-actions">
          <button type="button" class="btn" onClick={onAgain}>
            إعادة الموقف
          </button>
          <button type="button" class="btn ghost" onClick={onClose}>
            موقف آخر
          </button>
        </div>
      </div>
    </div>
  );
}
