// T-28 (FR-25): the i18n helper — saved-choice equivalence classes (valid / invalid / missing /
// storage that throws), key fallback, placeholders, Intl per locale, and parity of every
// dictionary in the web app (identical key sets and placeholders in Arabic and English).
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { after, describe, test } from 'node:test';
import * as i18n from '../../apps/web/src/lib/i18n.ts';

interface FakeRoot {
  lang: string;
  dir: string;
}

function env(stored: string | null | 'throws', root: FakeRoot = { lang: 'ar', dir: 'rtl' }) {
  const saved: string[] = [];
  const storage = {
    getItem: () => {
      if (stored === 'throws') throw new Error('SecurityError');
      return stored;
    },
    setItem: (_k: string, v: string) => {
      if (stored === 'throws') throw new Error('QuotaExceededError');
      saved.push(v);
    },
  };
  return { env: { storage: () => storage, root: () => root }, saved, root };
}

const noStorage: i18n.LocaleEnv = { storage: () => undefined, root: () => undefined };

after(() => i18n.setLocale('ar', noStorage));

describe('FR-25: saved language', () => {
  const cases: ReadonlyArray<[string, string | null | 'throws', i18n.Locale]> = [
    ['valid en', 'en', 'en'],
    ['valid ar', 'ar', 'ar'],
    ['missing', null, 'ar'],
    ['empty', '', 'ar'],
    ['invalid (EN, upper case)', 'EN', 'ar'],
    ['invalid (fr)', 'fr', 'ar'],
    ['invalid (en with space)', ' en', 'ar'],
    ['storage throws', 'throws', 'ar'],
  ];
  for (const [name, stored, want] of cases) {
    test(`FR-25: stored ${name} → ${want}`, () => {
      assert.equal(i18n.readSavedLocale(env(stored).env), want);
    });
  }

  test('FR-25: no storage at all → ar', () => {
    assert.equal(i18n.readSavedLocale(noStorage), 'ar');
  });

  test('FR-25: initLocale applies the saved language to <html lang dir>', () => {
    const e = env('en');
    assert.equal(i18n.initLocale(e.env), 'en');
    assert.deepEqual(e.root, { lang: 'en', dir: 'ltr' });
    assert.equal(i18n.getLocale(), 'en');
    const back = env('nope');
    assert.equal(i18n.initLocale(back.env), 'ar');
    assert.deepEqual(back.root, { lang: 'ar', dir: 'rtl' });
  });

  test('FR-25: setLocale saves, switches <html> and tells subscribers; unsubscribe stops it', () => {
    const e = env(null);
    const heard: i18n.Locale[] = [];
    const stop = i18n.onLocaleChange((l) => heard.push(l));
    i18n.setLocale('en', e.env);
    assert.deepEqual(e.saved, ['en']);
    assert.deepEqual(e.root, { lang: 'en', dir: 'ltr' });
    stop();
    i18n.setLocale('ar', e.env);
    assert.deepEqual(e.saved, ['en', 'ar']);
    assert.deepEqual(heard, ['en']);
    assert.equal(i18n.getLocale(), 'ar');
  });

  test('FR-25: storage that throws on save still switches the page (save → false)', () => {
    const e = env('throws');
    assert.equal(i18n.saveLocale('en', e.env), false);
    i18n.setLocale('en', e.env);
    assert.equal(i18n.getLocale(), 'en');
    assert.deepEqual(e.root, { lang: 'en', dir: 'ltr' });
    assert.equal(i18n.saveLocale('en', noStorage), false);
    assert.equal(i18n.saveLocale('en', env(null).env), true);
    i18n.setLocale('ar', noStorage);
  });

  test('FR-25: parseLocale accepts only the exact value en', () => {
    for (const v of [undefined, null, 1, {}, 'en-GB', 'ar'])
      assert.equal(i18n.parseLocale(v), 'ar');
    assert.equal(i18n.parseLocale('en'), 'en');
  });
});

const T = i18n.messages({ hi: 'مرحبًا {name}', bye: 'مع السلامة' }, { hi: 'Hello {name}', bye: '' });
const SAMPLE = i18n.registeredMessages().at(-1) as i18n.MessageSource;

describe('FR-25: messages and fallback', () => {
  test('FR-25: Arabic by default, English after the switch, live (getter) values', () => {
    i18n.setLocale('ar', noStorage);
    assert.equal(T.hi, 'مرحبًا {name}');
    i18n.setLocale('en', noStorage);
    assert.equal(T.hi, 'Hello {name}');
    assert.deepEqual(Object.keys(T), ['hi', 'bye']);
  });

  test('FR-25: an empty English text falls back to Arabic; an unknown key to the key', () => {
    i18n.setLocale('en', noStorage);
    assert.equal(T.bye, 'مع السلامة');
    assert.equal(i18n.lookup(SAMPLE, 'missing'), 'missing');
    i18n.setLocale('ar', noStorage);
    assert.equal(i18n.lookup(SAMPLE, 'missing'), 'missing');
  });

  test('FR-25: fill replaces known placeholders and keeps unknown ones', () => {
    assert.equal(
      i18n.fill('Hello {name}, {n} left {x}', { name: 'Sara', n: 3 }),
      'Hello Sara, 3 left {x}',
    );
    assert.equal(i18n.fill('no vars', {}), 'no vars');
  });

  test('FR-25: numbers and dates follow the locale (Latin digits in both)', () => {
    const d = new Date('2026-11-30T09:00:00Z');
    i18n.setLocale('en', noStorage);
    assert.equal(i18n.formatNumber(100000), '100,000');
    assert.equal(i18n.formatDate(d, { month: 'long', timeZone: 'UTC' }), 'November');
    i18n.setLocale('ar', noStorage);
    assert.equal(i18n.formatNumber(100000), '100,000');
    assert.equal(i18n.formatDate(d, { month: 'long', timeZone: 'UTC' }), 'نوفمبر');
  });
});

// Every module that may declare strings: the web libs and the views' dictionaries.
const webSrc = new URL('../../apps/web/src/', import.meta.url);
for (const dir of ['lib', 'i18n']) {
  const folder = new URL(`${dir}/`, webSrc);
  for (const file of readdirSync(folder).filter((f) => f.endsWith('.ts'))) {
    await import(new URL(file, folder).href);
  }
}

describe('FR-25: every dictionary of the web app', () => {
  const all = i18n.registeredMessages().filter((s) => s !== SAMPLE);
  const holes = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

  test('FR-25: dictionaries are declared (sanity: more than 20)', () => {
    assert.ok(all.length > 20, `only ${all.length} dictionaries found`);
  });

  test('FR-25: Arabic and English have identical key sets, no empty text, same placeholders', () => {
    for (const { ar, en } of all) {
      assert.deepEqual(Object.keys(en).sort(), Object.keys(ar).sort());
      for (const key of Object.keys(ar)) {
        assert.ok(ar[key] && en[key], `empty text for ${key}`);
        assert.deepEqual(
          holes(en[key] as string),
          holes(ar[key] as string),
          `placeholders of ${key}`,
        );
      }
    }
  });

  test('FR-25: English texts contain no Arabic letters', () => {
    for (const { en } of all) {
      for (const [key, text] of Object.entries(en)) assert.doesNotMatch(text, /[؀-ۿ]/, key);
    }
  });
});
