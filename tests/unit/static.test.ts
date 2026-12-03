import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Sql } from 'postgres';
import { buildApp } from '../../apps/server/src/app.ts';
import { isFilePath } from '../../apps/server/src/security.ts';

const cases = [
  { url: '/', method: 'GET', status: 200, body: 'INDEX' },
  { url: '/some/spa/route', method: 'GET', status: 200, body: 'INDEX' },
  { url: '/api/unknown', method: 'GET', status: 404, body: 'Not Found' },
  { url: '/api', method: 'GET', status: 404, body: 'Not Found' },
  { url: '/some/spa/route', method: 'POST', status: 404, body: 'Not Found' },
] as const;

// NFR-11 (gate cycle 2, info finding): a missing file must not come back as the SPA shell with 200.
// Anything under /assets/ and any path whose last segment has a file extension is a file, never a
// SPA route (the web app uses hash routes), so it is 404 when no such file exists.
const fileCases = [
  { url: '/assets/missing-TjMZKIQe.js', status: 404 },
  { url: '/assets/missing.css', status: 404 },
  { url: '/assets/', status: 404 },
  { url: '/assets', status: 404 },
  { url: '/%61ssets/x', status: 404 },
  { url: '/assets/missing.js?v=1', status: 404 },
  { url: '/favicon.ico', status: 404 },
  { url: '/robots.txt', status: 404 },
  { url: '/deep/dir/file.map', status: 404 },
  { url: '/.env', status: 404 },
  { url: '/bad%E0%A4%A', status: 400 },
  { url: '/assetsx/route', status: 200 },
  { url: '/deep/link', status: 200 },
  { url: '/deep/link/', status: 200 },
  { url: '/route?x=a.b', status: 200 },
  { url: '/v1.2/route', status: 200 },
  { url: '/index.html', status: 200 },
] as const;

test('NFR-11: unknown file paths answer 404, SPA routes keep the shell', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'beh-web-'));
  await writeFile(path.join(dir, 'index.html'), 'INDEX');
  const app = await buildApp({ sql: (() => undefined) as unknown as Sql, webRoot: dir });
  try {
    for (const c of fileCases) {
      const res = await app.inject({ method: 'GET', url: c.url });
      assert.equal(res.statusCode, c.status, c.url);
      assert.equal(res.body.includes('INDEX'), c.status === 200, c.url);
    }
  } finally {
    await app.close();
  }
});

for (const c of cases) {
  test(`NFR-11: static webRoot ${c.method} ${c.url} -> ${c.status}`, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'beh-web-'));
    await writeFile(path.join(dir, 'index.html'), 'INDEX');
    const app = await buildApp({ sql: (() => undefined) as unknown as Sql, webRoot: dir });
    const res = await app.inject({ method: c.method, url: c.url });
    assert.equal(res.statusCode, c.status);
    assert.ok(res.body.includes(c.body));
    await app.close();
  });
}

// Gate D-30: the SPA fallback used to return the reply (a thenable) from the not-found handler, so
// Fastify awaited it once more and stacked two extra 'close' listeners on every deep-link response
// (11 > the default 10 → MaxListenersExceededWarning in the test log).
test('NFR-11: SPA fallback and assets are served without a MaxListenersExceededWarning', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'beh-web-'));
  await writeFile(path.join(dir, 'index.html'), 'INDEX');
  const warnings: string[] = [];
  const onWarning = (w: Error) => {
    if (w.name === 'MaxListenersExceededWarning') warnings.push(w.message);
  };
  process.on('warning', onWarning);
  const app = await buildApp({ sql: (() => undefined) as unknown as Sql, webRoot: dir });
  try {
    for (const url of ['/', '/deep/link', '/index.html']) {
      const res = await app.inject({ method: 'GET', url });
      assert.equal(res.statusCode, 200, url);
      assert.equal(res.body, 'INDEX');
    }
    const missing = await app.inject({ method: 'GET', url: '/assets/missing-TjMZKIQe.js' });
    assert.equal(missing.statusCode, 404);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(warnings, []);
  } finally {
    process.off('warning', onWarning);
    await app.close();
  }
});

test('NFR-11: isFilePath treats a malformed escape as a file, never a SPA route', () => {
  assert.equal(isFilePath('/bad%E0%A4%A'), true);
  assert.equal(isFilePath('/route'), false);
  assert.equal(isFilePath('/%61ssets/x.js?y=1'), true);
});
