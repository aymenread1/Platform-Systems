// FR-25 (A-01): the interface in Arabic (default, the source text) or English. No library: each
// module declares its strings with `messages(ar, en)`, whose second argument must have exactly
// the keys of the first, so a missing or stray English key fails `tsc`. Learning content and
// server data are never translated here.

export type Locale = 'ar' | 'en';
export const LOCALES: readonly Locale[] = ['ar', 'en'];
export const DEFAULT_LOCALE: Locale = 'ar';
export const LOCALE_KEY = 'beh.locale';

/** Intl tags: Arabic keeps Gregorian dates and Latin digits, as the interface always had. */
export const INTL_TAG: Readonly<Record<Locale, string>> = {
  ar: 'ar-SA-u-ca-gregory-nu-latn',
  en: 'en-GB',
};
export const DIR: Readonly<Record<Locale, 'rtl' | 'ltr'>> = { ar: 'rtl', en: 'ltr' };

type Dict<K extends string> = Readonly<Record<K, string>>;
export interface MessageSource {
  readonly ar: Dict<string>;
  readonly en: Dict<string>;
}

let current: Locale = DEFAULT_LOCALE;
const listeners = new Set<(locale: Locale) => void>();
const registry: MessageSource[] = [];

export const getLocale = (): Locale => current;

/** A stored value → a locale; anything but exactly 'en' is Arabic. O(1). */
export const parseLocale = (value: unknown): Locale => (value === 'en' ? 'en' : 'ar');

/**
 * The text of `key` in the current locale. An English text that is somehow empty (never at
 * compile time) falls back to the Arabic source, and an unknown key to the key itself. O(1).
 */
export function lookup(source: MessageSource, key: string): string {
  const own = current === 'en' ? source.en[key] : undefined;
  return own || source.ar[key] || key;
}

/**
 * Declares a module's strings. The result reads like a plain record (`T.title`), each property a
 * getter of the current locale, so a re-render after a language switch shows the new text.
 * O(keys) once at import.
 */
export function messages<const A extends Dict<string>>(
  ar: A,
  en: { readonly [K in keyof A]: string },
): Dict<keyof A & string> {
  const source: MessageSource = { ar, en: en as Dict<string> };
  registry.push(source);
  const live: Record<string, string> = {};
  for (const key of Object.keys(ar)) {
    Object.defineProperty(live, key, { enumerable: true, get: () => lookup(source, key) });
  }
  return live as Dict<keyof A & string>;
}

/** Every dictionary declared so far (for the key-parity test). */
export const registeredMessages = (): readonly MessageSource[] => registry;

/** `{name}` placeholders → values; unknown placeholders stay as written. O(n). */
export function fill(template: string, vars: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{(\w+)\}/g, (all, name: string) =>
    name in vars ? String(vars[name]) : all,
  );
}

export const formatNumber = (n: number): string =>
  new Intl.NumberFormat(INTL_TAG[current]).format(n);

export const formatDate = (d: Date, options: Intl.DateTimeFormatOptions): string =>
  new Intl.DateTimeFormat(INTL_TAG[current], options).format(d);

/** Where the choice is kept and shown; the browser's by default, a fake in tests. */
export interface LocaleEnv {
  storage: () => Pick<Storage, 'getItem' | 'setItem'> | undefined;
  root: () => { lang: string; dir: string } | undefined;
}

const browserEnv: LocaleEnv = {
  storage: () => globalThis.localStorage,
  root: () => globalThis.document?.documentElement,
};

/**
 * The saved choice. Missing, unknown, or storage that throws (private mode, blocked site data)
 * all mean Arabic: the language is a convenience, never a reason to fail. O(1).
 */
export function readSavedLocale(env: LocaleEnv = browserEnv): Locale {
  try {
    return parseLocale(env.storage()?.getItem(LOCALE_KEY));
  } catch {
    return DEFAULT_LOCALE; // unreadable storage: the default language, by design
  }
}

/** Saves the choice; false when storage refuses (the switch still applies to this page). */
export function saveLocale(locale: Locale, env: LocaleEnv = browserEnv): boolean {
  try {
    const storage = env.storage();
    storage?.setItem(LOCALE_KEY, locale);
    return storage !== undefined;
  } catch {
    return false; // full or blocked storage: reported to the caller, the page still switches
  }
}

function apply(locale: Locale, env: LocaleEnv): void {
  current = locale;
  const root = env.root();
  if (root) {
    root.lang = locale;
    root.dir = DIR[locale];
  }
}

/** Startup: the saved language on <html lang dir> before the first render. */
export function initLocale(env: LocaleEnv = browserEnv): Locale {
  apply(readSavedLocale(env), env);
  return current;
}

/** Switches, saves and tells subscribers (the app root re-renders). */
export function setLocale(locale: Locale, env: LocaleEnv = browserEnv): void {
  apply(locale, env);
  saveLocale(locale, env);
  for (const listener of listeners) listener(locale);
}

export function onLocaleChange(listener: (locale: Locale) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
