import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkSmtpUrl, parseHost, parseTrustProxy } from '../../apps/server/src/config.ts';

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

// FIX-05 (NFR-09 deployment): HOST is the listen address. Unset or blank → 0.0.0.0 (as before:
// the container's port is published by the platform); an IP literal or a host name otherwise.
const hostCases: Array<[string, string | undefined, string | null]> = [
  ['unset', undefined, '0.0.0.0'],
  ['empty', '', '0.0.0.0'],
  ['blank', '  ', '0.0.0.0'],
  ['loopback IPv4', '127.0.0.1', '127.0.0.1'],
  ['padded', ' 127.0.0.1 ', '127.0.0.1'],
  ['any IPv4', '0.0.0.0', '0.0.0.0'],
  ['loopback IPv6', '::1', '::1'],
  ['any IPv6', '::', '::'],
  ['private address', '10.1.2.3', '10.1.2.3'],
  ['localhost', 'localhost', 'localhost'],
  ['host name', 'app-1.internal', 'app-1.internal'],
  ['bad IPv4', '256.1.1.1', null],
  ['short IPv4', '1.2.3', null],
  ['URL', 'http://localhost', null],
  ['with port', '127.0.0.1:3000', null],
  ['space inside', 'my host', null],
  ['leading hyphen', '-host', null],
  ['list', '127.0.0.1,::1', null],
];
for (const [label, input, expected] of hostCases) {
  test(`NFR-09: HOST ${label} → ${expected ?? 'refused'}`, () => {
    if (expected === null) assert.throws(() => parseHost(input), /HOST must be/);
    else assert.equal(parseHost(input), expected);
  });
}
