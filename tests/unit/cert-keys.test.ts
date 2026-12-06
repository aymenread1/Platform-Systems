// T-20 review (FR-19, FR-20, FR-01 ops): the certificate verify keys are their own secret with a
// key id and a previous key for rotation; CERT_VERIFY_KEY / TRUST_PROXY parsing; IPv6 clients
// rate-limited by /64; request logs show the path only (no query, no verify token).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import fc from 'fast-check';
import { parseCertKeys, parseTrustProxy } from '../../apps/server/src/config.ts';
import { logPath } from '../../apps/server/src/log.ts';
import { rateKey } from '../../apps/server/src/modules/auth/service.ts';
import {
  holderToken,
  keyId,
  tokenHash,
  verifyToken,
} from '../../apps/server/src/modules/certificates/token.ts';

const A = Buffer.alloc(32, 1);
const B = Buffer.alloc(32, 2);
const C = Buffer.alloc(32, 3);
const OTP = Buffer.alloc(32, 7);

test('FR-19: holderToken — current key, else previous; null when neither issued it', () => {
  const id = randomUUID();
  const underA = tokenHash(verifyToken(A, id));
  assert.equal(holderToken({ current: A }, id, underA), verifyToken(A, id));
  assert.equal(holderToken({ current: B, previous: A }, id, underA), verifyToken(A, id));
  assert.equal(holderToken({ current: B, previous: null }, id, underA), null);
  assert.equal(holderToken({ current: B, previous: C }, id, underA), null);
  assert.equal(holderToken({ current: A }, randomUUID(), underA), null, 'another certificate');
});

test('FR-19: key ids are 8 hex chars, stable per key, different per key, not the key itself', () => {
  assert.match(keyId(A), /^[0-9a-f]{8}$/);
  assert.equal(keyId(A), keyId(Buffer.alloc(32, 1)));
  assert.notEqual(keyId(A), keyId(B));
  assert.ok(!A.toString('hex').startsWith(keyId(A)));
});

test('FR-19: the token depends on the verify key only — the OTP key plays no part', () => {
  const id = randomUUID();
  assert.notEqual(verifyToken(A, id), verifyToken(OTP, id));
});

test('FR-19: CERT_VERIFY_KEY — required, ≥ 32 bytes (31/32), ≠ OTP key; previous optional, ≥ 32, ≠ current', () => {
  const s = (n: number, c = 'k') => c.repeat(n);
  assert.deepEqual(parseCertKeys(s(32), undefined, OTP), {
    current: Buffer.from(s(32)),
    previous: null,
  });
  assert.deepEqual(parseCertKeys(s(32), '  ', OTP).previous, null);
  assert.deepEqual(parseCertKeys(s(32), s(40, 'p'), OTP).previous, Buffer.from(s(40, 'p')));
  for (const [cur, prev, re] of [
    [undefined, undefined, /CERT_VERIFY_KEY is required/],
    ['', undefined, /CERT_VERIFY_KEY is required/],
    [s(31), undefined, /CERT_VERIFY_KEY must be at least 32 bytes/],
    [OTP.toString('latin1'), undefined, /must differ from OTP_HMAC_KEY/],
    [s(32), s(31, 'p'), /CERT_VERIFY_KEY_PREVIOUS must be at least 32 bytes/],
    [s(32), s(32), /PREVIOUS must differ from CERT_VERIFY_KEY/],
    [s(32), OTP.toString('latin1'), /PREVIOUS must differ from OTP_HMAC_KEY/],
  ] as const) {
    assert.throws(() => parseCertKeys(cur, prev, OTP), re, `${cur?.length}/${prev?.length}`);
  }
});

test('FR-01/FR-20: TRUST_PROXY in production must be explicit — unset/blank refused, none and lists accepted', () => {
  for (const v of [undefined, '', '  ']) {
    assert.throws(() => parseTrustProxy(v, true), /TRUST_PROXY is required in production/);
    assert.equal(parseTrustProxy(v, false), false, 'development: unset = none');
  }
  assert.equal(parseTrustProxy('none', true), false);
  assert.equal(parseTrustProxy(' none ', false), false);
  assert.deepEqual(parseTrustProxy('10.0.0.0/8', true), ['10.0.0.0/8']);
  assert.throws(() => parseTrustProxy('true', true), /proxy addresses or CIDRs/);
});

test('FR-20: rateKey — IPv4 as is, IPv4-mapped unwrapped, IPv6 by its /64, zone dropped', () => {
  for (const [ip, key] of [
    ['203.0.113.9', '203.0.113.9'],
    ['::ffff:203.0.113.9', '203.0.113.9'],
    ['2001:db8:1:2:aa:bb:cc:dd', '2001:db8:1:2::/64'],
    ['2001:0db8:0001:0002::1', '2001:db8:1:2::/64'],
    ['2001:db8:1:2::', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['::', '0:0:0:0::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['2001:DB8:1:2::9', '2001:db8:1:2::/64'],
    // not valid IPv6: kept whole (never merged with others)
    ['1:2:3:4:5:6:7', '1:2:3:4:5:6:7'],
    ['1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7:8:9'],
    ['1::2::3', '1::2::3'],
    ['1:2:3:4:5:6:7::8', '1:2:3:4:5:6:7::8'],
    ['g::1', 'g::1'],
  ] as const) {
    assert.equal(rateKey(ip), key, ip);
  }
});

test('FR-20 property: two addresses of one /64 share a key; different /64s never do', () => {
  const group = fc.integer({ min: 0, max: 0xffff }).map((n) => n.toString(16));
  const prefix = fc.array(group, { minLength: 4, maxLength: 4 });
  const host = fc.array(group, { minLength: 4, maxLength: 4 });
  fc.assert(
    fc.property(prefix, prefix, host, host, (p, q, h1, h2) => {
      const k = (pp: string[], hh: string[]) => rateKey([...pp, ...hh].join(':'));
      assert.equal(k(p, h1), k(p, h2));
      if (p.join(':') !== q.join(':')) assert.notEqual(k(p, h1), k(q, h1));
    }),
  );
});

test('FR-20/FR-16: logPath — path only, never the query; /verify/<token> redacted, encoded too', () => {
  const token = 'rtxyHsaZaG_N0lAr_2_dyl9s-Wqx9YMz3l9smosXg2s';
  for (const [url, want] of [
    ['/api/v1/reports/trainees?q=sara%40bank.sa&page=2', '/api/v1/reports/trainees'],
    ['/api/v1/reports/export?format=pdf&q=سارة', '/api/v1/reports/export'],
    ['/api/v1/health', '/api/v1/health'],
    ['/#/units?x=1', '/'],
    [`/verify/${token}`, '/verify/<redacted>'],
    [`/verify/${token}?utm=1`, '/verify/<redacted>'],
    [`/%76erify/${token}`, '/verify/<redacted>'],
    [`//VERIFY/${token}`, '/verify/<redacted>'],
    ['/verify/%E0%A4%A', '/verify/<redacted>'],
    ['/verify.css', '/verify.css'],
    ['/%E0%A4%A', '/%E0%A4%A'],
  ] as const) {
    assert.equal(logPath(url), want, url);
  }
});
