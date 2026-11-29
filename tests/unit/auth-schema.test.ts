// T-02 / FR-01 (critical): input rules for the OTP endpoints.
// email length and code length are independent inputs (separate checks, never combined in one
// condition), so each gets robust boundary values (6n+1) and equivalence classes; the worst-case
// product runs on the interacting variables of verification in tests/integration/auth.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emailSchema, otpCodeSchema, otpRequestSchema, otpVerifySchema } from '@beh/shared';

/** A syntactically valid address of exactly `length` characters. */
function emailOfLength(length: number): string {
  if (length < 20) return `${'u'.repeat(length - 5)}@b.sa`;
  const tail = '@bank.sa';
  let rest = length - tail.length;
  const local = 'u'.repeat(Math.min(rest, 64));
  rest -= local.length;
  const labels: string[] = [];
  while (rest > 0) {
    const n = Math.min(rest - 1, 60);
    labels.push(n > 0 ? 'd'.repeat(n) : '');
    rest -= n + 1;
  }
  const domain = labels.length ? `${labels.filter(Boolean).join('.')}.bank.sa` : 'bank.sa';
  const email = `${local}@${domain}`;
  assert.equal(email.length, length, `fixture length ${length}`);
  return email;
}

const emailBounds: Array<[string, number, boolean]> = [
  ['min- (5)', 5, false],
  ['min (6)', 6, true],
  ['min+ (7)', 7, true],
  ['nominal (30)', 30, true],
  ['max- (253)', 253, true],
  ['max (254)', 254, true],
  ['max+ (255)', 255, false],
];
for (const [label, length, ok] of emailBounds) {
  test(`FR-01: email length ${label} → ${ok ? 'accepted' : 'rejected'}`, () => {
    // No well-formed address has 5 characters (shortest is x@y.zz), so min- uses the closest shape.
    const email = length === 5 ? 'a@b.s' : emailOfLength(length);
    assert.equal(email.length, length);
    assert.equal(emailSchema.safeParse(email).success, ok);
  });
}

test('FR-01: email is lowercased', () => {
  assert.equal(emailSchema.parse('Trainee.One@Bank.SA'), 'trainee.one@bank.sa');
});

const badEmails: Array<[string, unknown]> = [
  ['empty', ''],
  ['null', null],
  ['undefined', undefined],
  ['number', 42],
  ['no @', 'trainee.bank.sa'],
  ['two @', 'a@b@bank.sa'],
  ['no tld', 'trainee@bank'],
  ['space inside', 'train ee@bank.sa'],
  ['leading space', ' trainee@bank.sa'],
  ['trailing newline', 'trainee@bank.sa\n'],
  ['arabic local part', 'متدرب@bank.sa'],
  ['emoji', '🏦@bank.sa'],
  ['sql injection', "' or 1=1 --@bank.sa"],
  ['header injection', 'trainee@bank.sa\r\nBcc: x@evil.sa'],
  ['address list', 'a@bank.sa,b@bank.sa'],
];
for (const [label, value] of badEmails) {
  test(`FR-01: email rejects ${label}`, () => {
    assert.equal(emailSchema.safeParse(value).success, false);
  });
}

const codeCases: Array<[string, unknown, boolean]> = [
  ['length 5 (min-)', '12345', false],
  ['length 6 (min = max)', '123456', true],
  ['length 7 (max+)', '1234567', false],
  ['all zeros', '000000', true],
  ['all nines', '999999', true],
  ['letters', '12a456', false],
  ['arabic-indic digits', '١٢٣٤٥٦', false],
  ['full-width digits', '１２３４５６', false],
  ['number type', 123456, false],
  ['negative', '-12345', false],
  ['decimal', '12345.', false],
  ['leading space', ' 123456', false],
  ['trailing newline', '123456\n', false],
  ['empty', '', false],
  ['null', null, false],
];
for (const [label, value, ok] of codeCases) {
  test(`FR-01: code ${label} → ${ok ? 'accepted' : 'rejected'}`, () => {
    assert.equal(otpCodeSchema.safeParse(value).success, ok);
  });
}

test('FR-01: request and verify bodies reject unknown fields', () => {
  assert.equal(otpRequestSchema.safeParse({ email: 'a@bank.sa', role: 'x' }).success, false);
  assert.equal(
    otpVerifySchema.safeParse({ email: 'a@bank.sa', code: '123456', tenant_id: 'x' }).success,
    false,
  );
  assert.equal(otpVerifySchema.safeParse({ email: 'a@bank.sa' }).success, false);
  assert.deepEqual(otpVerifySchema.parse({ email: 'A@Bank.sa', code: '012345' }), {
    email: 'a@bank.sa',
    code: '012345',
  });
});
