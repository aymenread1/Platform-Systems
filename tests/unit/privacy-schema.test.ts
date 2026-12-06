// T-05 / FR-23 (critical): the acknowledgement body and the notice text shipped to the web app.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PRIVACY_ACK_REQUIRED,
  PRIVACY_NOTICE,
  PRIVACY_VERSION,
  privacyAckSchema,
} from '@beh/shared';
import fc from 'fast-check';

test('FR-23: the current notice version is a positive integer', () => {
  assert.ok(Number.isInteger(PRIVACY_VERSION) && PRIVACY_VERSION >= 1);
  assert.match(PRIVACY_ACK_REQUIRED, /privacy-ack-required$/);
});

test('FR-23: property — the ack body is accepted iff it is exactly { version: PRIVACY_VERSION }', () => {
  fc.assert(
    fc.property(
      fc.oneof(fc.integer(), fc.double(), fc.string(), fc.constant(null), fc.boolean()),
      (v) => {
        return privacyAckSchema.safeParse({ version: v }).success === (v === PRIVACY_VERSION);
      },
    ),
  );
});

test('FR-23: the notice names the data, purpose, retention, rights and that data stays in KSA', () => {
  const text = PRIVACY_NOTICE.sections.map((s) => `${s.title} ${s.body}`).join(' ');
  for (const phrase of [
    'اسمك',
    'بريدك الإلكتروني',
    'رقمك الوظيفي',
    'فرعك',
    'نتائج تعلّمك',
    'التدريب',
    'تقارير',
    '12 شهرًا',
    'حذفها',
    'مسؤول المنصة في بنكك',
    'داخل المملكة العربية السعودية',
  ]) {
    assert.ok(text.includes(phrase), phrase);
  }
  assert.ok(PRIVACY_NOTICE.sections.every((s) => s.title.length > 0 && s.body.length > 0));
});
