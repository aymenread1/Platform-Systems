// T-06 / FR-01 (UI): Retry-After parsing and the resend countdown, by robust boundary values.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_WAIT_S,
  formatClock,
  parseRetryAfter,
  remainingSeconds,
} from '../../apps/web/src/lib/countdown.ts';

const NOW = Date.parse('2026-12-01T08:00:00Z');

test('FR-01: Retry-After delta-seconds, robust boundaries around [1, 86400]', () => {
  const cases: Array<[string | null, number]> = [
    ['0', 1], // below min → 1
    ['1', 1],
    ['2', 2],
    ['59', 59],
    ['900', 900],
    ['86399', 86399],
    ['86400', 86400],
    ['86401', 86400], // above max → clamped
    ['999999999999', 86400],
    [' 30 ', 30],
  ];
  for (const [header, want] of cases) assert.equal(parseRetryAfter(header, NOW), want, `${header}`);
});

test('FR-01: Retry-After missing or malformed falls back to the default wait', () => {
  for (const header of [
    null,
    '',
    '   ',
    '-1',
    '1.5',
    '1e3',
    '0x10',
    'abc',
    '9999999999999',
    '٣٠',
  ]) {
    assert.equal(parseRetryAfter(header, NOW), DEFAULT_WAIT_S, `${header}`);
  }
});

test('FR-01: Retry-After as an HTTP-date, robust boundaries around now', () => {
  const at = (ms: number) => new Date(NOW + ms).toUTCString();
  const cases: Array<[string, number]> = [
    [at(-60_000), 1], // past → 1
    [at(0), 1],
    [at(1000), 1],
    [at(2000), 2],
    [at(90_000), 90],
    [at(86_400_000), 86400],
    [at(86_401_000), 86400],
  ];
  for (const [header, want] of cases) assert.equal(parseRetryAfter(header, NOW), want, header);
  assert.equal(parseRetryAfter('Mon, 99 Foo 2026 xx', NOW), DEFAULT_WAIT_S);
});

test('FR-01: remaining seconds round up and never go negative', () => {
  const cases: Array<[number, number]> = [
    [-1001, 0],
    [-1, 0],
    [0, 0],
    [1, 1],
    [999, 1],
    [1000, 1],
    [1001, 2],
    [59_999, 60],
    [60_000, 60],
  ];
  for (const [delta, want] of cases)
    assert.equal(remainingSeconds(NOW + delta, NOW), want, `${delta}`);
});

test('FR-01: clock format m:ss at the minute boundaries', () => {
  const cases: Array<[number, string]> = [
    [-5, '0:00'],
    [0, '0:00'],
    [1, '0:01'],
    [9, '0:09'],
    [10, '0:10'],
    [59, '0:59'],
    [60, '1:00'],
    [61, '1:01'],
    [90, '1:30'],
    [599, '9:59'],
    [600, '10:00'],
    [3599, '59:59'],
    [3600, '60:00'],
    [1.9, '0:01'],
  ];
  for (const [s, want] of cases) assert.equal(formatClock(s), want, `${s}`);
});
