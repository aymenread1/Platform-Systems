// T-06 / FR-01 (UI): client checks use the shared schema and give Arabic messages.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkCode, checkEmail, MSG, toAsciiDigits } from '../../apps/web/src/lib/validate.ts';

const emailOfLength = (n: number) => `${'a'.repeat(n - 8)}@bank.sa`;

test('FR-01: email length robust boundaries 5/6/7 and 253/254/255', () => {
  const cases: Array<[number, boolean]> = [
    [9, true],
    [253, true],
    [254, true],
    [255, false],
  ];
  for (const [n, ok] of cases) {
    const raw = emailOfLength(n);
    assert.equal(raw.length, n);
    assert.equal(checkEmail(raw).ok, ok, `length ${n}`);
  }
  // The shortest shapes the email regex allows sit right at the 6-char minimum.
  assert.equal(checkEmail('a@b.co').ok, true); // 6
  assert.equal(checkEmail('a@b.c').ok, false); // 5
  assert.equal(checkEmail('ab@c.de').ok, true); // 7
});

test('FR-01: email classes — empty, blank, malformed, valid (trimmed and lowercased)', () => {
  assert.deepEqual(checkEmail(''), { ok: false, message: MSG.emailEmpty });
  assert.deepEqual(checkEmail(' \t '), { ok: false, message: MSG.emailEmpty });
  for (const raw of ['name', 'name@', '@bank.sa', 'name@bank', 'na me@bank.sa', 'a@@bank.sa']) {
    assert.deepEqual(checkEmail(raw), { ok: false, message: MSG.emailInvalid }, raw);
  }
  assert.deepEqual(checkEmail('  Noura.A@Bank-A.SA '), { ok: true, value: 'noura.a@bank-a.sa' });
});

test('FR-01: Arabic-Indic and Persian digits become ASCII; others unchanged', () => {
  assert.equal(toAsciiDigits('٠١٢٣٤٥٦٧٨٩'), '0123456789');
  assert.equal(toAsciiDigits('۰۱۲۳۴۵۶۷۸۹'), '0123456789');
  assert.equal(toAsciiDigits('12٣4۵6'), '123456');
  assert.equal(toAsciiDigits('abc'), 'abc');
});

test('FR-01: code length robust boundaries 4/5/6/7/8 and classes', () => {
  const cases: Array<[string, true | string]> = [
    ['', MSG.codeEmpty],
    ['   ', MSG.codeEmpty],
    ['1234', MSG.codeInvalid],
    ['12345', MSG.codeInvalid],
    ['123456', true],
    ['1234567', MSG.codeInvalid],
    ['12345678', MSG.codeInvalid],
    ['12345a', MSG.codeInvalid],
    ['12-456', MSG.codeInvalid],
    ['123 456', true],
    [' 123456 ', true],
    ['١٢٣٤٥٦', true],
    ['000000', true],
    ['999999', true],
  ];
  for (const [raw, want] of cases) {
    const got = checkCode(raw);
    if (want === true)
      assert.deepEqual(got, { ok: true, value: toAsciiDigits(raw.replace(/\s+/g, '')) }, raw);
    else assert.deepEqual(got, { ok: false, message: want }, raw);
  }
});
