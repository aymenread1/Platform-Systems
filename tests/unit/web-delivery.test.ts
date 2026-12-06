// Quality gate FIX-01 (NFR-10, NFR-11, FR-02): no third-party origin in the page or the CSP, fonts
// served from our own origin, pre-compressed static assets negotiated on Accept-Encoding, and
// no-store on every response except content-hashed assets (whatever the path spelling).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import type { Sql } from 'postgres';
import { buildApp } from '../../apps/server/src/app.ts';
import { CSP, IMMUTABLE, isHashedAsset } from '../../apps/server/src/security.ts';
import { precompress } from '../../scripts/precompress.ts';

const WEB = path.resolve(import.meta.dirname, '../../apps/web');
const EXTERNAL = /(?:https?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}/i;

test('NFR-10: CSP allows no external host — every source is a keyword', () => {
  for (const directive of CSP.split('; ')) {
    const [name, ...sources] = directive.split(' ');
    assert.ok(sources.length > 0, `${name} has sources`);
    for (const s of sources) assert.match(s, /^'(?:self|none)'$/, `${name} ${s}`);
  }
  assert.doesNotMatch(CSP, /googleapis|gstatic|https?:/);
});

test('NFR-10: index.html and every web stylesheet reference no external origin', async () => {
  const html = await readFile(path.join(WEB, 'index.html'), 'utf8');
  assert.doesNotMatch(html, EXTERNAL);
  const styles = path.join(WEB, 'src/styles');
  const files = (await readdir(styles)).filter((f) => f.endsWith('.css'));
  assert.ok(files.includes('fonts.css'));
  for (const f of files) {
    assert.doesNotMatch(await readFile(path.join(styles, f), 'utf8'), EXTERNAL, f);
  }
});

test('NFR-10/NFR-11: self-hosted faces — Arabic + Latin only, swap, local woff2 that exist', async () => {
  const css = await readFile(path.join(WEB, 'src/styles/fonts.css'), 'utf8');
  const faces = css.match(/@font-face\s*{[^}]*}/g) ?? [];
  // FIX-28 (D2-14): Plex Arabic 400/700 + Montserrat 400/600/700. The Plex Latin faces are gone:
  // Latin glyphs inside Arabic text (spaces, digits) use Montserrat, the brand's Latin face, which
  // the pages load anyway — 39 KB less before the LCP on every page.
  assert.equal(faces.length, 5);
  assert.doesNotMatch(css, /ibm-plex-sans-arabic-latin/);
  for (const face of faces) {
    assert.match(face, /font-display: swap;/);
    assert.match(face, /unicode-range:\s+U\+/);
    const url = /url\("?(\.\.\/fonts\/[a-z0-9-]+\.woff2)"?\)/.exec(face)?.[1];
    assert.ok(url, face);
    assert.match(url, /-(arabic|latin)-(400|600|700)-normal\.woff2$/);
    await readFile(path.join(WEB, 'src/styles', url));
  }
  const main = await readFile(path.join(WEB, 'src/main.tsx'), 'utf8');
  assert.match(main, /import '\.\/styles\/fonts\.css';/);
  const tokens = await readFile(path.join(WEB, 'src/styles/tokens.css'), 'utf8');
  assert.match(tokens, /--ar: "IBM Plex Sans Arabic", "Montserrat",/);
});

const hashedCases: Array<[string, boolean]> = [
  ['/srv/web/assets/index-TjMZKIQe.js', true],
  ['/srv/web/assets/index-uQBOirP3.css', true],
  ['/srv/web/assets/ibm-plex-sans-arabic-arabic-400-normal-Bx_1-2aZ.woff2', true],
  ['C:\\srv\\web\\assets\\shell-DXVfUr9B.js', true],
  ['/srv/web/assets/index-TjMZKIQe.js.br', true],
  ['/srv/web/assets/index-uQBOirP3.css.gz', true],
  ['/srv/web/index.html.br', false],
  ['/srv/web/assets/index-TjMZKIQe.js.zst', false],
  ['/srv/web/assets/index-TjMZKIQ.js', false],
  ['/srv/web/assets/index.js', false],
  ['/srv/web/index.html', false],
  ['/srv/web/logo.svg', false],
  ['/srv/web/other/index-TjMZKIQe.js', false],
  ['/srv/web/assets/index-TjMZKIQe.js.map', false],
];
for (const [file, hashed] of hashedCases) {
  test(`FR-02: isHashedAsset(${file}) → ${hashed}`, () => {
    assert.equal(isHashedAsset(file), hashed);
  });
}

const JS = `export const x = ${JSON.stringify('banking english '.repeat(400))};\n`;

async function webRoot(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'beh-web-'));
  await mkdir(path.join(dir, 'assets'));
  await writeFile(path.join(dir, 'index.html'), `<!doctype html>${'<p>INDEX</p>'.repeat(200)}`);
  await writeFile(path.join(dir, 'assets/index-TjMZKIQe.js'), JS);
  await writeFile(path.join(dir, 'assets/font-AbCd1234.woff2'), Buffer.alloc(4000, 1));
  await writeFile(path.join(dir, 'logo.svg'), '<svg/>');
  await precompress(dir);
  return dir;
}

test('NFR-11: precompress writes .br and .gz that round-trip, skips woff2 and tiny files', async () => {
  const dir = await webRoot();
  const assets = await readdir(path.join(dir, 'assets'));
  assert.deepEqual(assets.sort(), [
    'font-AbCd1234.woff2',
    'index-TjMZKIQe.js',
    'index-TjMZKIQe.js.br',
    'index-TjMZKIQe.js.gz',
  ]);
  const br = await readFile(path.join(dir, 'assets/index-TjMZKIQe.js.br'));
  const gz = await readFile(path.join(dir, 'assets/index-TjMZKIQe.js.gz'));
  assert.equal(brotliDecompressSync(br).toString(), JS);
  assert.equal(gunzipSync(gz).toString(), JS);
  assert.ok(br.length < gz.length && gz.length < JS.length);
  const top = await readdir(dir);
  assert.ok(top.includes('index.html.br') && top.includes('index.html.gz'));
  assert.ok(!top.includes('logo.svg.br'), 'a 6-byte file is not worth compressing');
  // Idempotent: a second run never compresses the .br / .gz files themselves.
  await precompress(dir);
  assert.equal((await readdir(path.join(dir, 'assets'))).length, 4);
});

async function app(): Promise<FastifyInstance> {
  const a = await buildApp({ sql: (() => undefined) as unknown as Sql, webRoot: await webRoot() });
  a.get('/api/v1/probe', async () => ({ ok: true }));
  return a;
}

const ASSET = '/assets/index-TjMZKIQe.js';
const encodingCases: Array<[string, string | undefined, string | undefined]> = [
  ['br, gzip', 'br, gzip', 'br'],
  ['gzip, deflate, br, zstd', 'gzip, deflate, br, zstd', 'br'],
  ['gzip only', 'gzip', 'gzip'],
  ['br refused', 'br;q=0, gzip', 'gzip'],
  ['identity', 'identity', undefined],
  ['no header', undefined, undefined],
];
for (const [label, accept, expected] of encodingCases) {
  test(`NFR-11: ${ASSET} with Accept-Encoding ${label} → ${expected ?? 'uncompressed'}`, async () => {
    const a = await app();
    try {
      const headers = accept === undefined ? {} : { 'accept-encoding': accept };
      const res = await a.inject({ method: 'GET', url: ASSET, headers });
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['content-encoding'], expected);
      assert.match(String(res.headers.vary), /accept-encoding/i);
      assert.match(String(res.headers['content-type']), /javascript/);
      assert.equal(Number(res.headers['content-length']), res.rawPayload.length);
      const body =
        expected === 'br'
          ? brotliDecompressSync(res.rawPayload)
          : expected === 'gzip'
            ? gunzipSync(res.rawPayload)
            : res.rawPayload;
      assert.equal(body.toString(), JS);
      assert.equal(res.headers['cache-control'], IMMUTABLE);
    } finally {
      await a.close();
    }
  });
}

const cacheCases: Array<[string, string, Record<string, string>]> = [
  ['/', 'no-store', {}],
  ['/index.html', 'no-store', {}],
  ['/deep/link', 'no-store', { 'accept-encoding': 'br' }],
  ['/logo.svg', 'no-store', {}],
  ['/api/v1/probe', 'no-store', {}],
  ['/%61pi/v1/probe', 'no-store', {}],
  ['/%61%70%69/v1/probe', 'no-store', {}],
  ['/api/v1/missing', 'no-store', {}],
  ['/assets/missing-TjMZKIQe.js', 'no-store', {}],
  [ASSET, IMMUTABLE, {}],
  ['/assets/font-AbCd1234.woff2', IMMUTABLE, { 'accept-encoding': 'br' }],
];
for (const [url, expected, headers] of cacheCases) {
  test(`FR-02: cache-control of GET ${url} → ${expected}`, async () => {
    const a = await app();
    try {
      const res = await a.inject({ method: 'GET', url, headers });
      assert.equal(res.headers['cache-control'], expected);
    } finally {
      await a.close();
    }
  });
}
