import { type ComponentChildren, Fragment } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { UI_FORM } from '../i18n/ui-form.ts';
import type { FieldErrors } from '../lib/form.ts';

interface FieldProps {
  id: string;
  label: string;
  value: string;
  error?: string;
  hint?: string;
  onInput: (value: string) => void;
  dir?: 'ltr' | 'auto';
  inputMode?: 'numeric' | 'email' | 'text';
  autocomplete?: string;
  maxLength?: number;
}

/** A labelled text input (email fields use inputMode="email"); its hint and error are tied to it with aria-describedby. */
export function TextField(p: FieldProps) {
  const hintId = p.hint ? `${p.id}-hint` : '';
  const errId = p.error ? `${p.id}-err` : '';
  return (
    <div class="field">
      <label for={p.id}>{p.label}</label>
      <input
        id={p.id}
        class="input"
        type="text"
        dir={p.dir}
        inputMode={p.inputMode}
        autocomplete={p.autocomplete ?? 'off'}
        spellcheck={false}
        maxLength={p.maxLength}
        value={p.value}
        aria-invalid={p.error ? true : undefined}
        aria-describedby={[hintId, errId].filter(Boolean).join(' ') || undefined}
        onInput={(e) => p.onInput(e.currentTarget.value)}
      />
      {p.hint && (
        <span id={hintId} class="hint">
          {p.hint}
        </span>
      )}
      {p.error && (
        <span id={errId} class="field-err">
          {p.error}
        </span>
      )}
    </div>
  );
}

interface SelectProps {
  id: string;
  label: string;
  value: string;
  error?: string;
  onChange: (value: string) => void;
  options: ReadonlyArray<readonly [string, string]>;
}

export function SelectField(p: SelectProps) {
  const errId = `${p.id}-err`;
  return (
    <div class="field">
      <label for={p.id}>{p.label}</label>
      <select
        id={p.id}
        class="input"
        value={p.value}
        aria-invalid={p.error ? true : undefined}
        aria-describedby={p.error ? errId : undefined}
        onChange={(e) => p.onChange(e.currentTarget.value)}
      >
        {p.options.map(([value, text]) => (
          <option key={value} value={value}>
            {text}
          </option>
        ))}
      </select>
      {p.error && (
        <span id={errId} class="field-err">
          {p.error}
        </span>
      )}
    </div>
  );
}

/**
 * The form's problems as a focused alert with a jump to each field (WCAG 3.3.1), or the server's
 * message. Re-focused on every new submit.
 */
export function ErrorSummary(p: {
  errors: FieldErrors;
  message: string;
  prefix: string;
  seq: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const fields = Object.entries(p.errors);
  const show = fields.length > 0 || p.message !== '';
  useEffect(() => {
    if (show && p.seq > 0) ref.current?.focus();
  }, [show, p.seq]);
  if (!show) return null;
  return (
    <div ref={ref} class="msg err summary" role="alert" tabIndex={-1}>
      {p.message && <p>{p.message}</p>}
      {fields.length > 0 && (
        <ul>
          {fields.map(([field, text]) => (
            <li key={field}>
              {field ? (
                // A button, not a #link: the hash is the app's router.
                <button
                  type="button"
                  class="btn link"
                  onClick={() => document.getElementById(`${p.prefix}-${field}`)?.focus()}
                >
                  {text}
                </button>
              ) : (
                text
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** A form card with a heading; children are the fields and buttons. */
export function FormCard(p: {
  title: string;
  onSubmit: (e: Event) => void;
  children: ComponentChildren;
}) {
  return (
    <form class="card admin-form" onSubmit={p.onSubmit} noValidate>
      <h3>{p.title}</h3>
      {p.children}
    </form>
  );
}

/** One field of a FieldList: a text input, or a select when `options` is given. */
export interface FieldSpec {
  key: string;
  label: string;
  dir?: 'ltr' | 'auto';
  inputMode?: 'numeric' | 'email';
  hint?: string;
  options?: ReadonlyArray<readonly [string, string]>;
}

interface FieldListProps {
  prefix: string;
  specs: readonly FieldSpec[];
  values: Readonly<Record<string, string>>;
  errors: FieldErrors;
  onInput: (key: string, value: string) => void;
}

/** The fields of a form in a responsive grid; ids are `${prefix}-${key}` (the summary's targets). */
export function FieldList(p: FieldListProps) {
  return (
    <div class="grid2">
      {p.specs.map((s) => {
        const common = {
          id: `${p.prefix}-${s.key}`,
          label: s.label,
          value: p.values[s.key] ?? '',
          error: p.errors[s.key],
        };
        return s.options ? (
          <SelectField
            key={s.key}
            {...common}
            options={s.options}
            onChange={(v) => p.onInput(s.key, v)}
          />
        ) : (
          <TextField
            key={s.key}
            {...common}
            dir={s.dir}
            inputMode={s.inputMode}
            hint={s.hint}
            onInput={(v) => p.onInput(s.key, v)}
          />
        );
      })}
    </div>
  );
}

/** Loading, error and empty states of an admin list. */
export function ListState(p: { loading: boolean; error: string; empty: string | null }) {
  if (p.error) {
    return (
      <p class="status error" role="alert">
        {p.error}
      </p>
    );
  }
  if (p.loading) {
    return (
      <p class="status" role="status">
        {UI_FORM.loading}
      </p>
    );
  }
  return p.empty ? <p class="status">{p.empty}</p> : null;
}

/**
 * A translated text whose `{name}` placeholders are markup (a <bdi>, a <code>, a number in a
 * pill), so the words can move per language while the elements keep their semantics. O(n).
 */
export function Fill(p: { text: string; vars: Readonly<Record<string, ComponentChildren>> }) {
  const parts = p.text.split(/\{(\w+)\}/);
  return (
    <>
      {parts.map((part, i) => (
        <Fragment key={i}>{i % 2 === 1 ? (p.vars[part] ?? `{${part}}`) : part}</Fragment>
      ))}
    </>
  );
}
