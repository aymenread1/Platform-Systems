import type { ScenarioResult } from '@beh/shared';
import { useEffect, useRef } from 'preact/hooks';
import { SIM_UI } from '../i18n/simulator.ts';
import { fill } from '../lib/i18n.ts';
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
          {SIM_UI.yourScore}{' '}
          <span class="en" dir="ltr">
            {result.percent}%
          </span>
        </h3>
        <p class="note">
          {fill(SIM_UI.points, { points: result.points, max: result.maxPoints })}{' '}
          {verdict(result.percent)}
        </p>
        <div class="sim-actions">
          <button type="button" class="btn" onClick={onAgain}>
            {SIM_UI.replay}
          </button>
          <button type="button" class="btn ghost" onClick={onClose}>
            {SIM_UI.another}
          </button>
        </div>
      </div>
    </div>
  );
}
