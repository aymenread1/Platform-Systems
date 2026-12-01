import type { ScenarioRun as RunInfo, StepResult } from '@beh/shared';
import { useEffect, useRef } from 'preact/hooks';
import { SIM_UI } from '../i18n/simulator.ts';
import { GRADE_CLASS, GRADE_TEXT } from '../lib/scenarios.ts';
import { canSpeak, speak } from '../lib/speech.ts';

/** FR-11: the pieces of one simulator step — the trainee's answer with its feedback, the choice. */
export type Step = RunInfo['steps'][number];

export function Answered({ step, fb, focus }: { step: Step; fb: StepResult; focus: boolean }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (focus) ref.current?.focus();
  }, [focus]);
  const text = step.options.find((o) => o.id === fb.optionId)?.text;
  return (
    <>
      <div class="bubble you" lang="en">
        <small>YOU</small>
        {text}
      </div>
      <p ref={ref} tabIndex={-1} class={`fb ${GRADE_CLASS[fb.grade]}`}>
        <b>{GRADE_TEXT[fb.grade]}:</b> {fb.feedback_ar}
      </p>
    </>
  );
}

interface PickProps {
  step: Step;
  /** Move focus to the first option (after «الخطوة التالية»; the first step keeps the title's). */
  focus: boolean;
  busy: boolean;
  onPick: (optionId: string) => void;
}

export function Pick({ step, focus, busy, onPick }: PickProps) {
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focus) first.current?.focus();
  }, [focus, step.id]);
  return (
    <>
      {canSpeak(window) && (
        <div class="sim-listen">
          <button
            type="button"
            class="say"
            aria-label={SIM_UI.listen}
            onClick={() => speak(window, step.prompt)}
          >
            <span aria-hidden="true">▶</span>
          </button>
          <span class="note">{SIM_UI.listen}</span>
        </div>
      )}
      <fieldset class="pl-options">
        <legend class="sim-pick">{SIM_UI.pick}</legend>
        {step.options.map((o, j) => (
          <button
            type="button"
            key={o.id}
            ref={j === 0 ? first : undefined}
            class="opt en"
            lang="en"
            disabled={busy}
            onClick={() => onPick(o.id)}
          >
            {o.text}
          </button>
        ))}
      </fieldset>
    </>
  );
}
