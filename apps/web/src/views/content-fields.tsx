import type { ContentKind } from '@beh/shared';
import { FIELDS_TEXT as T } from '../i18n/content.ts';
import {
  addOption,
  type Draft,
  FIELDS,
  type FieldDef,
  isQuestion,
  MAX_OPTIONS,
  MIN_OPTIONS,
  removeOption,
  setOption,
} from '../lib/content-form.ts';
import type { FieldErrors } from '../lib/form.ts';
import { fill } from '../lib/i18n.ts';
import { SelectField, TextField } from '../ui/form.tsx';

// T-23 / FR-21: the editor's fields per kind. Ids are `ce-<field>` (the error summary's targets).

/** Step grades (A-08), labelled in the current language (read on render). */
const grades = () =>
  [
    ['2', T.gradeExcellent],
    ['1', T.gradeAcceptable],
    ['0', T.gradeWrong],
  ] as const;

/** A labelled multi-line input with its error tied by aria-describedby. */
function LongField(p: {
  id: string;
  label: string;
  value: string;
  error?: string;
  dir?: 'ltr';
  onInput: (v: string) => void;
}) {
  const errId = `${p.id}-err`;
  return (
    <div class="field">
      <label for={p.id}>{p.label}</label>
      <textarea
        id={p.id}
        class="input ce-long"
        dir={p.dir ?? 'auto'}
        rows={3}
        value={p.value}
        aria-invalid={p.error ? true : undefined}
        aria-describedby={p.error ? errId : undefined}
        onInput={(e) => p.onInput(e.currentTarget.value)}
      />
      {p.error && (
        <span id={errId} class="field-err">
          {p.error}
        </span>
      )}
    </div>
  );
}

function Field(p: { def: FieldDef; d: Draft; errors: FieldErrors; set: (d: Draft) => void }) {
  const { def, d } = p;
  const common = {
    id: `ce-${def.key}`,
    label: def.label,
    value: d.fields[def.key] ?? '',
    error: p.errors[def.key],
  };
  const put = (v: string) => p.set({ ...d, fields: { ...d.fields, [def.key]: v } });
  if (def.choices) return <SelectField {...common} options={def.choices} onChange={put} />;
  if (def.long) return <LongField {...common} dir={def.dir} onInput={put} />;
  return <TextField {...common} dir={def.dir ?? 'auto'} onInput={put} />;
}

/** Question options: text of each, the correct one chosen with a radio. */
function QuestionOptions(p: { d: Draft; errors: FieldErrors; set: (d: Draft) => void }) {
  const { d } = p;
  return (
    <>
      {d.options.map((o, i) => (
        // by position: two options may share a text while being typed
        <div class="ce-opt" key={i}>
          <label class="check ce-correct">
            <input
              id={i === 0 ? 'ce-correct' : undefined}
              type="radio"
              name="ce-correct"
              checked={d.correct === i}
              onChange={() => p.set({ ...d, correct: i })}
            />
            <span>{T.correct}</span>
          </label>
          <TextField
            id={`ce-opt-${i}`}
            label={fill(T.option, { n: i + 1 })}
            dir="ltr"
            value={o.text}
            error={p.errors[`opt-${i}`]}
            onInput={(text) => p.set(setOption(d, i, { text }))}
          />
          <RemoveButton d={d} i={i} set={p.set} />
        </div>
      ))}
    </>
  );
}

/** Step options: the employee's reply, its grade (A-08) and the Arabic feedback. */
function StepOptions(p: { d: Draft; errors: FieldErrors; set: (d: Draft) => void }) {
  const { d } = p;
  return (
    <>
      {d.options.map((o, i) => (
        <div class="ce-opt" key={o.id || i}>
          <TextField
            id={`ce-opt-${i}`}
            label={fill(T.reply, { n: i + 1 })}
            dir="ltr"
            value={o.text}
            error={p.errors[`opt-${i}`]}
            onInput={(text) => p.set(setOption(d, i, { text }))}
          />
          <SelectField
            id={`ce-grade-${i}`}
            label={fill(T.replyGrade, { n: i + 1 })}
            value={o.grade}
            error={p.errors[`grade-${i}`]}
            options={grades()}
            onChange={(grade) => p.set(setOption(d, i, { grade }))}
          />
          <TextField
            id={`ce-fb-${i}`}
            label={fill(T.replyFeedback, { n: i + 1 })}
            value={o.feedback_ar}
            error={p.errors[`fb-${i}`]}
            onInput={(feedback_ar) => p.set(setOption(d, i, { feedback_ar }))}
          />
          <RemoveButton d={d} i={i} set={p.set} />
        </div>
      ))}
    </>
  );
}

function RemoveButton(p: { d: Draft; i: number; set: (d: Draft) => void }) {
  if (p.d.options.length <= MIN_OPTIONS) return null;
  return (
    <button type="button" class="btn ghost" onClick={() => p.set(removeOption(p.d, p.i))}>
      {fill(T.removeOption, { n: p.i + 1 })}
    </button>
  );
}

/** Every field of `kind`, then its options (questions and steps). */
export function ContentFields(p: {
  kind: ContentKind;
  d: Draft;
  errors: FieldErrors;
  set: (d: Draft) => void;
}) {
  const hasOptions = isQuestion(p.kind) || p.kind === 'step';
  return (
    <>
      <div class="grid2">
        {FIELDS[p.kind].map((def) => (
          <Field key={def.key} def={def} d={p.d} errors={p.errors} set={p.set} />
        ))}
      </div>
      {hasOptions && (
        <fieldset id="ce-options" class="checks ce-options" tabIndex={-1}>
          <legend>{T.options}</legend>
          {p.errors.correct && <p class="field-err">{p.errors.correct}</p>}
          {p.errors.options && <p class="field-err">{p.errors.options}</p>}
          {p.kind === 'step' ? <StepOptions {...p} /> : <QuestionOptions {...p} />}
          {p.d.options.length < MAX_OPTIONS && (
            <button type="button" class="btn ghost" onClick={() => p.set(addOption(p.kind, p.d))}>
              {T.addOption}
            </button>
          )}
        </fieldset>
      )}
    </>
  );
}
