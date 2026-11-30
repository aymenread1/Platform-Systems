// T-20 (FR-19, FR-20) critical: the verify token (format, entropy, independence from the id
// order and the serial), the per-IP window limiter (BVA 30 / 31, window edge, bounded memory),
// and the server-rendered page (escaping, RTL, no script, nothing private).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { certificateSchema, revokeSchema } from '@beh/shared';
import fc from 'fast-check';
import { conflictType } from '../../apps/server/src/db/conflict.ts';
import { WindowLimiter } from '../../apps/server/src/modules/certificates/rate-limit.ts';
import {
  TOKEN_RE,
  tokenHash,
  verifyToken,
} from '../../apps/server/src/modules/certificates/token.ts';
import {
  escapeHtml,
  limitedPage,
  unknownPage,
  VERIFY_CSS,
  verifiedPage,
} from '../../apps/server/src/modules/certificates/verify-page.ts';

const KEY = Buffer.alloc(32, 7);

test('FR-19: the verify token is 43 base64url chars (256 bits), stable per id, distinct per id and key', () => {
  const id = randomUUID();
  const t = verifyToken(KEY, id);
  assert.match(t, TOKEN_RE);
  assert.equal(Buffer.from(t, 'base64url').length, 32);
  assert.equal(verifyToken(KEY, id), t, 'the holder always gets the same link');
  assert.notEqual(verifyToken(Buffer.alloc(32, 8), id), t, 'another secret, another token');
  assert.equal(tokenHash(t).length, 32);
  assert.ok(!t.includes(id.replaceAll('-', '').slice(0, 8)), 'not derived visibly from the id');
  assert.ok(certificateSchema.shape.verifyPath.safeParse(`/verify/${t}`).success);
});

test('FR-19 property: 2000 tokens are all distinct, and their bits are balanced (~50% ones)', () => {
  const seen = new Set<string>();
  let ones = 0;
  for (let i = 0; i < 2000; i++) {
    const t = verifyToken(KEY, randomUUID());
    seen.add(t);
    for (const byte of Buffer.from(t, 'base64url')) {
      for (let b = byte; b; b >>= 1) ones += b & 1;
    }
  }
  assert.equal(seen.size, 2000);
  const ratio = ones / (2000 * 256);
  assert.ok(ratio > 0.49 && ratio < 0.51, `ones ratio ${ratio}`);
});

test('FR-20: rate limit BVA — 30 in a minute pass, the 31st waits; the next window passes again', () => {
  const l = new WindowLimiter(30, 60_000);
  for (let i = 1; i <= 30; i++) assert.equal(l.hit('1.2.3.4', 1000 + i), 0, `hit ${i}`);
  assert.equal(l.hit('1.2.3.4', 1031), 60, '31st: Retry-After 60 s');
  assert.equal(l.hit('5.6.7.8', 1031), 0, 'another address has its own window');
  assert.equal(l.hit('1.2.3.4', 1000 + 1 + 59_999), 1, 'last ms of the window still refused');
  assert.equal(l.hit('1.2.3.4', 1001 + 60_000), 0, 'a new window');
});

test('FR-20: the limiter stays bounded — the oldest window is evicted at maxKeys', () => {
  const l = new WindowLimiter(1, 60_000, 3);
  for (const ip of ['a', 'b', 'c', 'd']) l.hit(ip, 0);
  assert.equal(l.size, 3);
  assert.equal(l.hit('a', 1), 0, 'a was evicted, so it starts over');
  assert.ok(l.hit('d', 1) > 0, 'd is still counted');
});

test('FR-20 property: never more than `limit` hits pass per key per window', () => {
  fc.assert(
    fc.property(
      fc.array(fc.tuple(fc.constantFrom('x', 'y'), fc.nat(1000)), { maxLength: 200 }),
      (hits) => {
        const l = new WindowLimiter(5, 10_000);
        const passed = new Map<string, number>();
        for (const [k, dt] of hits.sort((p, q) => p[1] - q[1])) {
          if (l.hit(k, dt) === 0) passed.set(k, (passed.get(k) ?? 0) + 1);
        }
        for (const n of passed.values()) assert.ok(n <= 5);
      },
    ),
  );
});

const ROW = {
  holder_name: 'سارة <script>alert(1)</script> & "Co"',
  program: 'banking-english',
  serial: 'IC-BE-2026-000042',
  issued_at: new Date(Date.UTC(2026, 11, 31, 21, 30)),
  revoked: false,
};

test('FR-20: the page escapes the name, is Arabic RTL, has no script or inline style, shows the facts', () => {
  const html = verifiedPage(ROW);
  assert.match(html, /<html lang="ar" dir="rtl">/);
  assert.ok(!/<script/i.test(html), 'no script element at all');
  assert.ok(!/style=/i.test(html) && !/<style/i.test(html), 'no inline style (CSP)');
  assert.match(html, /<link rel="stylesheet" href="\/verify.css">/);
  assert.ok(html.includes('سارة &lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;Co&quot;'));
  assert.ok(html.includes('الشهادة صالحة'));
  assert.ok(html.includes('IC-BE-2026-000042'));
  assert.ok(html.includes('1 يناير 2027'), 'issue date as the Riyadh day');
  assert.ok(verifiedPage({ ...ROW, revoked: true }).includes('الشهادة ملغاة'));
  for (const p of [unknownPage(), limitedPage()]) {
    assert.ok(!/<script/i.test(p));
    assert.match(p, /dir="rtl"/);
  }
  assert.equal(escapeHtml(`<a href='x'>&</a>`), '&lt;a href=&#39;x&#39;&gt;&amp;&lt;/a&gt;');
  assert.match(VERIFY_CSS, /prefers-color-scheme:dark/);
});

test('FR-19: revoke reason 1–500 after trimming (0 / 1 / 500 / 501), unknown keys refused', () => {
  for (const [reason, ok] of [
    ['', false],
    ['   ', false],
    ['x', true],
    ['x'.repeat(500), true],
    [` ${'x'.repeat(500)} `, true],
    ['x'.repeat(501), false],
  ] as const) {
    assert.equal(revokeSchema.safeParse({ reason }).success, ok, `${reason.length}`);
  }
  assert.equal(revokeSchema.safeParse({ reason: 'x', extra: 1 }).success, false);
  assert.equal(revokeSchema.safeParse({}).success, false);
});

test('FR-19: a second certificate for the programme maps to 409 FINAL_CERTIFIED', () => {
  const e = { code: '23505', constraint_name: 'certificates_user_id_program_key' };
  assert.equal(conflictType(e), 'urn:beh:problem:final-certified');
});
