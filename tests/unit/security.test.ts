// T-03 / FR-02, FR-03 (critical): CSRF origin check, security headers, cookie parsing, APP_ORIGIN.
// The origin check is a full decision table: 7 methods × 6 Origin classes × 5 Sec-Fetch-Site
// values = 210 cases, plus the /api vs non-/api path condition.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import type { Sql } from 'postgres';
import { buildApp } from '../../apps/server/src/app.ts';
import { parseOrigins } from '../../apps/server/src/config.ts';
import { readToken } from '../../apps/server/src/modules/auth/session.ts';
import { CSP } from '../../apps/server/src/security.ts';

const noDb = (() => undefined) as unknown as Sql;
const ALLOWED = ['http://localhost:5173', 'https://hub.example.sa'];

async function probeApp(opts: { hsts?: boolean; webRoot?: string } = {}): Promise<FastifyInstance> {
  const app = await buildApp({ sql: noDb, allowedOrigins: ALLOWED, ...opts });
  const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
  app.route({ method: [...methods], url: '/api/v1/probe', handler: async () => ({ ok: true }) });
  app.route({ method: [...methods], url: '/probe', handler: async () => ({ ok: true }) });
  app.get('/api/v1/boom', async () => {
    throw new Error('boom');
  });
  return app;
}

const METHODS = ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const ORIGINS: Array<[string, string | undefined, boolean]> = [
  ['absent', undefined, false],
  ['allowed dev', 'http://localhost:5173', true],
  ['allowed prod', 'https://hub.example.sa', true],
  ['foreign', 'https://evil.example', false],
  ['opaque null', 'null', false],
  ['allowed host, other port', 'http://localhost:5174', false],
];
const SITES = [undefined, 'same-origin', 'none', 'same-site', 'cross-site'] as const;

test('FR-02: origin decision table 7×6×5 on /api — unsafe methods need an allowed origin', async () => {
  const app = await probeApp();
  let n = 0;
  try {
    for (const method of METHODS) {
      for (const [label, origin, allowed] of ORIGINS) {
        for (const site of SITES) {
          const headers: Record<string, string> = {};
          if (origin !== undefined) headers.origin = origin;
          if (site !== undefined) headers['sec-fetch-site'] = site;
          const res = await app.inject({ method, url: '/api/v1/probe', headers });
          const unsafe = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
          const pass =
            !unsafe ||
            (origin !== undefined ? allowed : site !== 'cross-site' && site !== 'same-site');
          assert.equal(res.statusCode, pass ? 200 : 403, `${method} origin=${label} site=${site}`);
          if (!pass) assert.match(String(res.headers['content-type']), /problem\+json/);
          n++;
        }
      }
    }
  } finally {
    await app.close();
  }
  assert.equal(n, 210);
});

// Review finding: a path test on the raw URL was bypassed by `/%61pi/...`, which the router decodes
// to /api. The check therefore applies to every unsafe method whatever the path spelling.
test('FR-02: origin check holds for any path spelling (encoded, double slash, query, non-api)', async () => {
  const app = await probeApp();
  try {
    const headers = { origin: 'https://evil.example' };
    for (const url of [
      '/api/v1/probe',
      '/api/v1/probe?x=1',
      '/%61pi/v1/probe',
      '/%61%70%69/v1/probe',
      '//api/v1/probe',
      '/probe',
    ]) {
      const res = await app.inject({ method: 'POST', url, headers });
      assert.equal(res.statusCode, 403, url);
    }
    const ok = { origin: 'http://localhost:5173' };
    assert.equal(
      (await app.inject({ method: 'POST', url: '/%61pi/v1/probe', headers: ok })).statusCode,
      200,
    );
  } finally {
    await app.close();
  }
});

test('FR-02: property — any origin outside the allow-list is refused for POST', async () => {
  const app = await probeApp();
  try {
    await fc.assert(
      fc.asyncProperty(fc.webUrl(), async (url) => {
        const origin = new URL(url).origin;
        fc.pre(!ALLOWED.includes(origin));
        const res = await app.inject({ method: 'POST', url: '/api/v1/probe', headers: { origin } });
        assert.equal(res.statusCode, 403);
      }),
      { numRuns: 100 },
    );
  } finally {
    await app.close();
  }
});

const EXPECTED_HEADERS = {
  'content-security-policy': CSP,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  // Gate D-35: powerful features off, and no cross-origin window or embedding of any response.
  'permissions-policy':
    'accelerometer=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), ' +
    'magnetometer=(), microphone=(), midi=(), payment=(), usb=()',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
};

// Gate D-35: the new headers must not break what the browser loads from this origin — the public
// verify page (SPA route), a hashed asset, and PDF / XLSX attachments — so each still answers 200
// with its body and its own content type and disposition.
test('FR-02: added isolation headers keep the verify page, assets and PDF/XLSX downloads working', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'beh-web-'));
  await mkdir(path.join(dir, 'assets'));
  await writeFile(path.join(dir, 'index.html'), 'INDEX');
  await writeFile(path.join(dir, 'assets', 'index-TjMZKIQe.js'), 'JS');
  const app = await probeApp({ webRoot: dir });
  const files = [
    ['pdf', 'application/pdf', '%PDF-1.7'],
    ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'PK'],
  ] as const;
  for (const [ext, type, body] of files) {
    app.get(`/api/v1/file.${ext}`, async (_req, reply) =>
      reply.type(type).header('content-disposition', `attachment; filename="r.${ext}"`).send(body),
    );
  }
  try {
    const expect: Array<[string, string, RegExp]> = [
      ['/verify/abc123', 'INDEX', /text\/html/],
      ['/assets/index-TjMZKIQe.js', 'JS', /javascript/],
      ['/api/v1/file.pdf', '%PDF-1.7', /application\/pdf/],
      ['/api/v1/file.xlsx', 'PK', /spreadsheetml/],
    ];
    for (const [url, body, type] of expect) {
      const res = await app.inject({ method: 'GET', url });
      assert.equal(res.statusCode, 200, url);
      assert.equal(res.body, body, url);
      assert.match(String(res.headers['content-type']), type, url);
      for (const [name, value] of Object.entries(EXPECTED_HEADERS)) {
        assert.equal(res.headers[name], value, `${name} on ${url}`);
      }
    }
  } finally {
    await app.close();
  }
});

for (const hsts of [false, true]) {
  test(`FR-02: security headers on every kind of response (hsts=${hsts})`, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'beh-web-'));
    await writeFile(path.join(dir, 'index.html'), 'INDEX');
    const app = await probeApp({ hsts, webRoot: dir });
    try {
      const responses = await Promise.all([
        app.inject({ method: 'GET', url: '/' }),
        app.inject({ method: 'GET', url: '/deep/link' }),
        app.inject({ method: 'GET', url: '/api/v1/probe' }),
        app.inject({ method: 'GET', url: '/api/v1/missing' }),
        app.inject({ method: 'GET', url: '/api/v1/boom' }),
        app.inject({ method: 'POST', url: '/api/v1/probe', headers: { origin: 'null' } }),
      ]);
      assert.deepEqual(
        responses.map((r) => r.statusCode),
        [200, 200, 200, 404, 500, 403],
      );
      for (const res of responses) {
        for (const [name, value] of Object.entries(EXPECTED_HEADERS)) {
          assert.equal(res.headers[name], value, `${name} on ${res.statusCode}`);
        }
        const sts = res.headers['strict-transport-security'];
        assert.equal(sts, hsts ? 'max-age=31536000; includeSubDomains' : undefined);
      }
      // Gate FIX-01: no-store is the default for every response, pages and errors included (only
      // content-hashed assets are cached: tests/unit/web-delivery.test.ts).
      for (const res of responses) assert.equal(res.headers['cache-control'], 'no-store');
    } finally {
      await app.close();
    }
  });
}

test('FR-02: CSP forbids inline script, framing, plugins and base-tag hijack', () => {
  const d = Object.fromEntries(
    CSP.split('; ').map((p) => [p.split(' ')[0], p.split(' ').slice(1).join(' ')]),
  );
  assert.equal(d['script-src'], "'self'");
  assert.ok(!CSP.includes('unsafe-inline') && !CSP.includes('unsafe-eval'));
  assert.equal(d['frame-ancestors'], "'none'");
  assert.equal(d['object-src'], "'none'");
  assert.equal(d['base-uri'], "'none'");
  assert.equal(d['default-src'], "'self'");
});

const TOKEN = 'A'.repeat(43);
const cookieCases: Array<[string, string | undefined, string | null]> = [
  ['no header', undefined, null],
  ['empty header', '', null],
  ['other cookies only', 'a=1; b=2', null],
  ['valid', `__Host-sid=${TOKEN}`, TOKEN],
  ['valid among others', `a=1; __Host-sid=${TOKEN}; b=2`, TOKEN],
  ['42 chars', `__Host-sid=${'A'.repeat(42)}`, null],
  ['44 chars', `__Host-sid=${'A'.repeat(44)}`, null],
  ['base64 not base64url', `__Host-sid=${'+'.repeat(43)}`, null],
  ['sql injection', "__Host-sid=' or 1=1 --", null],
  ['empty value', '__Host-sid=', null],
  ['name without value first', `__Host-sidX; __Host-sid=${TOKEN}`, TOKEN],
  ['prefixless name ignored', `sid=${TOKEN}`, null],
  ['first of two wins', `__Host-sid=${TOKEN}; __Host-sid=${'B'.repeat(43)}`, TOKEN],
];
for (const [label, header, expected] of cookieCases) {
  test(`FR-02: session cookie parsing — ${label}`, () => {
    assert.equal(readToken(header), expected);
  });
}

const originCases: Array<[string, string | undefined, string[] | null]> = [
  ['unset', undefined, null],
  ['blank', ' , ', null],
  ['one', 'http://localhost:5173', ['http://localhost:5173']],
  [
    'two with spaces',
    'http://localhost:5173 , https://hub.example.sa',
    ['http://localhost:5173', 'https://hub.example.sa'],
  ],
  ['trailing slash', 'https://hub.example.sa/', null],
  ['path', 'https://hub.example.sa/app', null],
  ['upper-case host', 'https://Hub.example.sa', null],
  ['wildcard', '*', null],
  ['null', 'null', null],
  ['no scheme', 'hub.example.sa', null],
];
for (const [label, input, expected] of originCases) {
  test(`FR-02: APP_ORIGIN ${label} → ${expected ? 'accepted' : 'refused'}`, () => {
    if (expected) assert.deepEqual(parseOrigins(input), expected);
    else assert.throws(() => parseOrigins(input), /APP_ORIGIN/);
  });
}
