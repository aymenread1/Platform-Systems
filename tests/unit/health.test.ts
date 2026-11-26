import assert from 'node:assert/strict';
import { test } from 'node:test';
import { healthResponseSchema } from '@beh/shared';
import type { Sql } from 'postgres';
import { buildApp } from '../../apps/server/src/app.ts';

const SECRET = 'secret-internal-detail-xyz';

const fakes: Record<string, () => Promise<unknown>> = {
  ok: async () => [{ '?column?': 1 }],
  throws: async () => {
    throw new Error(SECRET);
  },
  slow: () => new Promise((resolve) => setTimeout(resolve, 300)),
};
const fakeSql = (kind: string) => (() => fakes[kind]?.()) as unknown as Sql;

const cases = [
  { kind: 'ok', status: 200, contentType: 'application/json' },
  { kind: 'throws', status: 503, contentType: 'application/problem+json' },
  { kind: 'slow', status: 503, contentType: 'application/problem+json' },
];

for (const c of cases) {
  test(`T-00: health with ${c.kind} db returns ${c.status}`, async () => {
    const app = await buildApp({ sql: fakeSql(c.kind), healthTimeoutMs: 50 });
    const res = await app.inject('/api/v1/health');
    assert.equal(res.statusCode, c.status);
    assert.ok(String(res.headers['content-type']).startsWith(c.contentType));
    if (c.status === 200) {
      assert.deepEqual(healthResponseSchema.parse(res.json()), { status: 'ok', db: 'up' });
    } else {
      assert.deepEqual(res.json(), {
        type: 'about:blank',
        title: 'Service Unavailable',
        status: 503,
      });
      assert.ok(!res.body.includes(SECRET));
      assert.ok(!res.body.toLowerCase().includes('timed out'));
    }
    await app.close();
  });
}

test('T-00: unknown route returns 404 problem+json', async () => {
  const app = await buildApp({ sql: fakeSql('ok') });
  const res = await app.inject('/api/v1/nope');
  assert.equal(res.statusCode, 404);
  assert.match(String(res.headers['content-type']), /application\/problem\+json/);
  await app.close();
});

test('T-00: unhandled handler error returns generic 500 without details', async () => {
  const app = await buildApp({ sql: fakeSql('ok') });
  app.get('/boom', () => {
    throw new Error(SECRET);
  });
  const res = await app.inject('/boom');
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.json(), {
    type: 'about:blank',
    title: 'Internal Server Error',
    status: 500,
  });
  assert.ok(!res.body.includes(SECRET));
  await app.close();
});

test('T-00: shared schema rejects wrong health payloads', () => {
  for (const bad of [
    {},
    { status: 'ok' },
    { status: 'down', db: 'up' },
    { status: 'ok', db: 'x' },
  ]) {
    assert.equal(healthResponseSchema.safeParse(bad).success, false);
  }
});
