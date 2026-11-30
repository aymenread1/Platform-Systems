// T-04 / FR-22 (critical): input rules of audit entries and of the platform audit query.
// Equivalence classes for action/target/meta, robust boundaries for meta size and target length,
// fast-check properties: no value carrying an email or a space (names) ever passes as meta.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  auditActionSchema,
  auditEntrySchema,
  auditMetaSchema,
  auditQuerySchema,
  auditTargetSchema,
} from '@beh/shared';
import fc from 'fast-check';

test('FR-22: the action list is fixed — sign-in, logout and privacy plus the later audited actions', () => {
  for (const a of [
    'auth.login.success',
    'auth.login.failure',
    'auth.logout',
    'privacy.ack',
    'certificate.revoke',
    'scenario.submit',
  ]) {
    assert.ok(auditActionSchema.safeParse(a).success, a);
  }
  for (const a of ['', 'auth.login', 'AUTH.LOGOUT', 'user.delete', 'auth.logout ', 42]) {
    assert.equal(auditActionSchema.safeParse(a).success, false, String(a));
  }
});

// Robust BVA on the id part of a target (1–80 characters) and the kind (1–19).
const TARGETS: Array<[string, boolean]> = [
  ['user:', false],
  ['user:a', true],
  ['user:ab', true],
  [`user:${'a'.repeat(79)}`, true],
  [`user:${'a'.repeat(80)}`, true],
  [`user:${'a'.repeat(81)}`, false],
  [`${'k'.repeat(19)}:1`, true],
  [`${'k'.repeat(20)}:1`, false],
  [':1', false],
  ['user:a b', false],
  ['user:x@y.sa', false],
  ['User:1', false],
  ["user:1' or '1'='1", false],
];
for (const [target, ok] of TARGETS) {
  test(`FR-22: target ${JSON.stringify(target.length > 30 ? `${target.slice(0, 12)}…(${target.length})` : target)} → ${ok}`, () => {
    assert.equal(auditTargetSchema.safeParse(target).success, ok);
  });
}

const METAS: Array<[string, unknown, boolean]> = [
  ['empty', {}, true],
  [
    'ids, counts and flags',
    { rows: 12, source: 'xlsx', dryRun: false, prev: null, ref: 'a1-b2:c3' },
    true,
  ],
  ['10 keys (max)', Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, i])), true],
  ['11 keys (max+)', Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, i])), false],
  ['value of 64 chars (max)', { v: 'a'.repeat(64) }, true],
  ['value of 65 chars (max+)', { v: 'a'.repeat(65) }, false],
  ['an email value', { v: 'a@b.sa' }, false],
  ['an Arabic name value', { v: 'محمد' }, false],
  ['a value with a space', { v: 'John Smith' }, false],
  ['an email key', { email: 'x' }, false],
  ['a fullName key', { fullName: 'x' }, false],
  ['an employeeNo key', { employeeNo: '1' }, false],
  ['a phone key', { phone: '1' }, false],
  ['an otp key', { otp: '1' }, false],
  ['a nested object', { v: { a: 1 } }, false],
  ['an array value', { v: [1] }, false],
  ['Infinity', { v: Number.POSITIVE_INFINITY }, false],
  ['a key with a capital first letter', { Rows: 1 }, false],
  ['a key of 33 chars', { [`k${'a'.repeat(32)}`]: 1 }, false],
];
for (const [label, meta, ok] of METAS) {
  test(`FR-22: meta — ${label} → ${ok ? 'accepted' : 'rejected'}`, () => {
    assert.equal(auditMetaSchema.safeParse(meta).success, ok);
  });
}

test('FR-22: an entry is strict — action required, unknown fields such as actorId rejected', () => {
  assert.ok(auditEntrySchema.safeParse({ action: 'user.create' }).success);
  assert.equal(auditEntrySchema.safeParse({}).success, false);
  assert.equal(auditEntrySchema.safeParse({ action: 'user.create', actorId: 'x' }).success, false);
  assert.equal(auditEntrySchema.safeParse({ action: 'user.create', tenantId: 'x' }).success, false);
});

test('FR-22: property — no meta value containing "@" or whitespace is ever accepted', () => {
  const bad = fc
    .tuple(fc.string(), fc.constantFrom('@', ' ', '\t', '\n'), fc.string())
    .map(([a, c, b]) => `${a}${c}${b}`);
  fc.assert(fc.property(bad, (v) => !auditMetaSchema.safeParse({ v }).success));
});

test('FR-22: property — every accepted meta round-trips through JSON within 1 KB', () => {
  const value = fc.oneof(
    fc.stringMatching(/^[A-Za-z0-9_.:-]{0,64}$/),
    fc.integer(),
    fc.boolean(),
    fc.constant(null),
  );
  const meta = fc.dictionary(fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/), value, { maxKeys: 10 });
  fc.assert(
    fc.property(meta, (m) => {
      const parsed = auditMetaSchema.safeParse(m);
      if (!parsed.success) return true; // a generated key may hit the personal-data list
      const json = JSON.stringify(parsed.data);
      return Buffer.byteLength(json) <= 1024 && JSON.stringify(JSON.parse(json)) === json;
    }),
  );
});

test('FR-22: query defaults to limit 50 and leaves filters out', () => {
  assert.deepEqual(auditQuerySchema.parse({}), { limit: 50 });
});

test('FR-22: property — any limit string is accepted iff it is a plain integer 1–100', () => {
  fc.assert(
    fc.property(
      fc.oneof(fc.integer({ min: -5, max: 200 }).map(String), fc.string({ maxLength: 4 })),
      (s) => {
        const ok = /^[1-9][0-9]*$/.test(s) && Number(s) <= 100;
        return auditQuerySchema.safeParse({ limit: s }).success === ok;
      },
    ),
  );
});
