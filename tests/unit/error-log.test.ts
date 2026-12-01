// Gate D-32 (FR-23 personal data in logs): an unhandled error is logged by its safe fields only.
// A postgres.js error carries `detail` (e.g. Key (email)=(...)), `parameters` (the bound request
// values) and `query`; a whole-object log line would copy them, and any request body or token, out.
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import type { Sql } from 'postgres';
import { buildApp } from '../../apps/server/src/app.ts';
import { safeErr } from '../../apps/server/src/log.ts';

const EMAIL = 'leak.me@bank-a.sa';
const TOKEN = 'tok_9f8e7d6c5b4a39281706f5e4d3c2b1a0';

function pgLikeError(): Error {
  return Object.assign(new Error('insert or update on table "users" violates a constraint'), {
    code: '23514',
    severity: 'ERROR',
    detail: `Key (email)=(${EMAIL}) is not present in table "users".`,
    where: `SQL function "x" with ${TOKEN}`,
    hint: `retry with ${EMAIL}`,
    query: `insert into users (email) values ('${EMAIL}')`,
    parameters: [EMAIL, TOKEN],
    body: { email: EMAIL, token: TOKEN },
  });
}

async function logOf(thrown: () => unknown) {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, done) {
      lines.push(String(chunk));
      done();
    },
  });
  const app = await buildApp({
    sql: (() => undefined) as unknown as Sql,
    logger: { level: 'error', stream },
  });
  app.post('/api/v1/boom', async () => {
    throw thrown();
  });
  try {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/boom?token=${TOKEN}`,
      headers: { cookie: `__Host-sid=${TOKEN}`, authorization: `Bearer ${TOKEN}` },
      payload: { email: EMAIL, token: TOKEN },
    });
    assert.equal(res.statusCode, 500);
    return lines.map((l) => JSON.parse(l)).filter((l) => l.msg === 'unhandled error');
  } finally {
    await app.close();
  }
}

test('FR-23: unhandled error log keeps code, message and stack, and never detail, parameters, body or tokens', async () => {
  const [entry, ...rest] = await logOf(pgLikeError);
  assert.equal(rest.length, 0);
  assert.ok(entry, 'the error is logged');
  assert.deepEqual(Object.keys(entry.err).sort(), ['code', 'message', 'stack', 'type']);
  assert.equal(entry.err.code, '23514');
  assert.equal(entry.err.type, 'Error');
  assert.match(entry.err.message, /violates a constraint/);
  assert.match(entry.err.stack, /error-log\.test\.ts/);
  const raw = JSON.stringify(entry);
  for (const secret of [EMAIL, TOKEN, 'Key (email)', 'parameters', 'detail']) {
    assert.ok(!raw.includes(secret), `log line holds ${secret}`);
  }
});

// Equivalence classes of what a handler may throw: Error with/without code, numeric code,
// a 5xx statusCode, and non-Error values (string, object, null).
const THROWN: Array<[string, () => unknown, Record<string, unknown>]> = [
  ['plain Error', () => new Error('plain'), { type: 'Error', message: 'plain' }],
  [
    'Error with a 5xx statusCode',
    () => Object.assign(new TypeError('bad'), { statusCode: 502 }),
    { type: 'TypeError', message: 'bad', statusCode: 502 },
  ],
  [
    'numeric code is dropped',
    () => Object.assign(new Error('n'), { code: 7 }),
    { type: 'Error', message: 'n' },
  ],
  ['a thrown string', () => `${EMAIL} ${TOKEN}`, { type: 'string', message: '' }],
  ['a thrown object', () => ({ email: EMAIL, token: TOKEN }), { type: 'object', message: '' }],
];

test('FR-23: safeErr of an Error without a stack, of null and of undefined', () => {
  const err = Object.assign(new RangeError('r'), { code: 'E1' });
  err.stack = undefined;
  assert.deepEqual(safeErr(err), { type: 'RangeError', message: 'r', code: 'E1', stack: '' });
  assert.deepEqual(safeErr(null), { type: 'null', message: '', stack: '' });
  assert.deepEqual(safeErr(undefined), { type: 'undefined', message: '', stack: '' });
});
for (const [label, thrown, expected] of THROWN) {
  test(`FR-23: unhandled error log for ${label} holds only the safe fields`, async () => {
    const [entry] = await logOf(thrown);
    assert.ok(entry);
    const { stack, ...rest } = entry.err;
    assert.deepEqual(rest, expected);
    assert.equal(typeof stack, 'string');
    if (!(thrown() instanceof Error)) assert.equal(stack, '');
    const raw = JSON.stringify(entry);
    assert.ok(!raw.includes(EMAIL) && !raw.includes(TOKEN), raw);
  });
}
