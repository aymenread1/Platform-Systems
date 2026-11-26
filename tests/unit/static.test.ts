import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Sql } from 'postgres';
import { buildApp } from '../../apps/server/src/app.ts';

const cases = [
  { url: '/', method: 'GET', status: 200, body: 'INDEX' },
  { url: '/some/spa/route', method: 'GET', status: 200, body: 'INDEX' },
  { url: '/api/unknown', method: 'GET', status: 404, body: 'Not Found' },
  { url: '/api', method: 'GET', status: 404, body: 'Not Found' },
  { url: '/some/spa/route', method: 'POST', status: 404, body: 'Not Found' },
] as const;

for (const c of cases) {
  test(`T-00: static webRoot ${c.method} ${c.url} -> ${c.status}`, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'beh-web-'));
    await writeFile(path.join(dir, 'index.html'), 'INDEX');
    const app = await buildApp({ sql: (() => undefined) as unknown as Sql, webRoot: dir });
    const res = await app.inject({ method: c.method, url: c.url });
    assert.equal(res.statusCode, c.status);
    assert.ok(res.body.includes(c.body));
    await app.close();
  });
}
