// T-12 / FR-12 (low): the phrase-search text rules shared by the server and the tests.
// Techniques: normalisation as a table (case, the three hamza forms, alef maqsura, ta marbuta,
// tashkeel, tatweel, digits, whitespace, NFKC); BVA on the 100-character limit (0, 1, 99, 100, 101
// and a surrogate pair straddling the limit); the query schema (default, strict keys, unit id);
// properties: normalising twice changes nothing, case never matters, marks never matter.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeSearch, PHRASE_QUERY_MAX, phraseQuerySchema, truncateQuery } from '@beh/shared';
import fc from 'fast-check';

const NORMALISATION: Array<[string, string, string]> = [
  ['upper case', 'TRANSFER', 'transfer'],
  ['mixed case', 'Wire TransFer', 'wire transfer'],
  ['hamza above', 'أوقف', 'اوقف'],
  ['hamza below', 'إحالة', 'احاله'],
  ['madda', 'آمن', 'امن'],
  ['wasla', 'ٱلبنك', 'البنك'],
  ['alef maqsura', 'إلى', 'الي'],
  ['ta marbuta', 'الحوالة', 'الحواله'],
  ['fatha damma kasra', 'سَيُفَعِّل', 'سيفعل'],
  ['shadda', 'مُصَرِّف', 'مصرف'],
  ['dagger alef', 'هَٰذا', 'هذا'],
  ['tatweel', 'بطـــاقة', 'بطاقه'],
  ['Arabic-Indic digits', '٣٫٧٤ ٠١٢٣٤٥٦٧٨٩', '3٫74 0123456789'],
  ['extended digits', '۰۱۲۳۴۵۶۷۸۹', '0123456789'],
  ['runs of whitespace', '  wire \t\n  transfer  ', 'wire transfer'],
  ['full-width letters (NFKC)', 'ＴＲＡＮＳＦＥＲ', 'transfer'],
  ['presentation form (NFKC)', 'ﻻ', 'لا'],
  ['empty', '', ''],
  ['only blanks', '   ', ''],
  ['hamza on waw/ya is kept', 'مؤسسة ئ', 'مؤسسه ئ'],
];
for (const [name, input, expected] of NORMALISATION) {
  test(`FR-12: normalizeSearch — ${name}: ${JSON.stringify(input)} → ${JSON.stringify(expected)}`, () => {
    assert.equal(normalizeSearch(input), expected);
  });
}

test('FR-12: the three hamza spellings of alef normalise to one form', () => {
  const forms = ['أحمد', 'إحمد', 'آحمد', 'احمد'].map(normalizeSearch);
  assert.equal(new Set(forms).size, 1);
});

test('FR-12: BVA — truncateQuery at 0, 1, 99, 100, 101 and 5000 characters', () => {
  assert.equal(PHRASE_QUERY_MAX, 100);
  for (const [n, kept] of [
    [0, 0],
    [1, 1],
    [99, 99],
    [100, 100],
    [101, 100],
    [5000, 100],
  ] as const) {
    const out = truncateQuery('x'.repeat(n));
    assert.equal(out.length, kept, `length ${n}`);
  }
  // The 101st character is the one that goes.
  assert.equal(truncateQuery(`${'a'.repeat(100)}b`), 'a'.repeat(100));
});

test('FR-12: truncation counts characters, never splitting an emoji at the limit', () => {
  const emoji = '😀';
  const at99 = `${'a'.repeat(99)}${emoji}${emoji}`; // 101 characters
  assert.equal(Array.from(truncateQuery(at99)).length, 100);
  assert.equal(truncateQuery(at99), `${'a'.repeat(99)}${emoji}`);
  // 100 emoji (200 UTF-16 units) are 100 characters: kept whole.
  assert.equal(truncateQuery(emoji.repeat(100)), emoji.repeat(100));
});

test('FR-12: phraseQuerySchema — defaults, truncation, strict keys, unit id', () => {
  assert.deepEqual(phraseQuerySchema.parse({}), { q: '' });
  assert.deepEqual(phraseQuerySchema.parse({ q: '' }), { q: '' });
  assert.equal(phraseQuerySchema.parse({ q: 'y'.repeat(300) }).q.length, 100);
  const id = '0B7E3C1A-5D2F-4A6B-8C9D-1E2F3A4B5C6D';
  assert.equal(phraseQuerySchema.parse({ unit: id }).unit, id.toLowerCase());
  for (const bad of [
    { unit: 'not-a-uuid' },
    { unit: '' },
    { unit: ['a', 'b'] },
    { q: ['a', 'b'] },
    { q: 5 },
    { extra: '1' },
  ]) {
    assert.equal(phraseQuerySchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
});

test('FR-12: property — normalizeSearch is idempotent and ignores case and marks', () => {
  const arabic = fc.string({
    unit: fc.constantFrom(...'أإآاىيةهبتثجحخدذرزسشصضطظعغفقكلمنوؤئء ًٌٍَُِّْـ٠١٢٣'),
    maxLength: 30,
  });
  fc.assert(
    fc.property(fc.oneof(fc.string({ maxLength: 40 }), arabic), (s) => {
      const once = normalizeSearch(s);
      assert.equal(normalizeSearch(once), once);
    }),
    { numRuns: 300 },
  );
  fc.assert(
    fc.property(fc.string({ unit: 'grapheme-ascii', maxLength: 30 }), (s) => {
      assert.equal(normalizeSearch(s.toUpperCase()), normalizeSearch(s.toLowerCase()));
    }),
    { numRuns: 200 },
  );
  fc.assert(
    fc.property(fc.string({ unit: fc.constantFrom(...'ًٌٍَُِّْـ'), maxLength: 12 }), (marks) => {
      assert.equal(normalizeSearch(`بن${marks}ك`), 'بنك');
    }),
    { numRuns: 100 },
  );
});
