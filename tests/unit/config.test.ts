import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkSmtpUrl, parseTrustProxy } from '../../apps/server/src/config.ts';

const proxyCases: Array<[string, string | undefined, false | string[]]> = [
  ['unset', undefined, false],
  ['empty', '', false],
  ['blank', '  ', false],
  ['single address', '10.0.0.5', ['10.0.0.5']],
  ['single CIDR', '10.0.0.0/8', ['10.0.0.0/8']],
  ['list with spaces', '10.0.0.0/8, 172.16.0.0/12', ['10.0.0.0/8', '172.16.0.0/12']],
];
for (const [label, input, expected] of proxyCases) {
  test(`FR-01: TRUST_PROXY ${label} → ${JSON.stringify(expected)}`, () => {
    assert.deepEqual(parseTrustProxy(input), expected);
  });
}

for (const value of ['true', '1', '2']) {
  test(`FR-01: TRUST_PROXY=${value} is refused (a client could pick its rate-limit key)`, () => {
    assert.throws(() => parseTrustProxy(value), /proxy addresses or CIDRs/);
  });
}

// Decision table: production × TLS scheme × local relay.
const smtpCases: Array<[string, boolean, boolean]> = [
  ['smtps://mail.example.sa:465', true, true],
  ['smtp://mail.example.sa:587', true, false],
  ['smtp://localhost:1025', true, true],
  ['smtp://127.0.0.1:25', true, true],
  ['smtp://[::1]:25', true, true],
  ['smtp://mail.example.sa:587', false, true],
  ['smtps://mail.example.sa:465', false, true],
];
for (const [url, production, ok] of smtpCases) {
  test(`FR-01: SMTP_URL ${url} in ${production ? 'production' : 'dev'} → ${ok ? 'ok' : 'refused'}`, () => {
    if (ok) assert.equal(checkSmtpUrl(url, production), url);
    else assert.throws(() => checkSmtpUrl(url, production), /smtps:\/\//);
  });
}

test('FR-01: TRUST_PROXY=none means no proxy, in development and production', () => {
  assert.equal(parseTrustProxy('none'), false);
  assert.equal(parseTrustProxy('none', true), false);
  assert.throws(() => parseTrustProxy(undefined, true), /required in production/);
});
