// FIX-03 / CLAUDE.md rule 7 (FR-03; D-06, D-20): the route-inventory guard. It builds the real app
// (no database: the pool is lazy) and lists what Fastify registers.
// 1. docs/api/openapi.json documents exactly the registered routes (scripts/check-openapi.ts).
// 2. Every registered route under /api/v1, except the public allow-list, is in ISOLATION below
//    with the test files holding its cross-bank negative test and its permission (403/401) test.
//    A new route without that entry fails this test, so rule 7 is enforced, not a convention.
// 3. (gate cycle 2, L2) Each registered file really exercises its route: the file, with the local
//    helpers it imports, names every literal segment of the path and, for a write, the method.
// Platform-only routes have no other bank's resource; their cross-bank test is that the bank
// roles of both banks are refused.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { check, registeredRoutes } from '../../scripts/check-openapi.ts';

const ROOT = new URL('../../', import.meta.url);
const OPENAPI = fileURLToPath(new URL('docs/api/openapi.json', ROOT));

/** Public by design (FR-01 sign-in, FR-20 verify, health, the signed-out session probe). */
const PUBLIC = new Set([
  'GET /api/v1/health',
  'GET /api/v1/session',
  'POST /api/v1/auth/otp/request',
  'POST /api/v1/auth/otp/verify',
]);

type Files = { crossBank: string; permission: string };
const I = (file: string) => `tests/integration/${file}.test.ts`;
const both = (file: string): Files => ({ crossBank: I(file), permission: I(file) });

/** Rule 7 register: route → the tests of its cross-bank refusal and its permission refusal. */
const ISOLATION: Record<string, Files> = {
  'POST /api/v1/auth/logout': both('session'),
  'GET /api/v1/me': both('session'),
  'POST /api/v1/me/privacy-ack': both('privacy'),
  'GET /api/v1/learn/home': both('home-api'),
  'GET /api/v1/learn/placement': both('placement-api'),
  'POST /api/v1/learn/placement/attempts': both('placement-api'),
  'GET /api/v1/learn/units': both('units-api'),
  'GET /api/v1/learn/units/:id': both('units-api'),
  'POST /api/v1/learn/units/:id/quiz-attempts': both('units-api'),
  'GET /api/v1/learn/vocab': both('vocab-api'),
  'PUT /api/v1/learn/vocab/:termId': both('vocab-api'),
  'GET /api/v1/learn/scenarios': both('scenarios-api'),
  'GET /api/v1/learn/scenarios/:id': both('scenarios-api'),
  'POST /api/v1/learn/scenarios/:id/runs': both('scenarios-api'),
  'POST /api/v1/learn/scenarios/:id/runs/:runId/steps/:stepId/check': both('scenarios-api'),
  'POST /api/v1/learn/scenarios/:id/attempts': both('scenarios-api'),
  'GET /api/v1/learn/phrases': both('phrases-api'),
  'GET /api/v1/learn/final': both('cross-bank-api'),
  'POST /api/v1/learn/final/start': both('cross-bank-api'),
  'POST /api/v1/learn/final/:attemptId/submit': both('final-security'),
  'GET /api/v1/learn/certificate': both('cross-bank-api'),
  'GET /api/v1/learn/certificate.pdf': both('certificate-pdf'),
  'GET /api/v1/learn/certificate/file': both('certificate-pdf'),
  'GET /api/v1/reports/summary': both('reports-summary'),
  'GET /api/v1/reports/trainees': both('reports-summary'),
  'GET /api/v1/reports/export': both('report-export'),
  'GET /api/v1/admin/branches': both('cross-bank-api'),
  'POST /api/v1/admin/branches': both('branches-api'),
  'PUT /api/v1/admin/branches/:id': both('branches-api'),
  'POST /api/v1/admin/branches/:id/archive': both('branches-api'),
  'PUT /api/v1/admin/branches/:id/managers': both('branches-api'),
  'GET /api/v1/admin/users': both('users-api'),
  'POST /api/v1/admin/users': both('users-api'),
  'GET /api/v1/admin/users/:id': both('users-api'),
  'PUT /api/v1/admin/users/:id': both('users-api'),
  'POST /api/v1/admin/users/:id/enable': both('users-api'),
  'POST /api/v1/admin/users/:id/disable': both('users-api'),
  'DELETE /api/v1/admin/users/:id': both('data-erase-rules'),
  'GET /api/v1/admin/users/:id/data-export': both('data-export'),
  'GET /api/v1/admin/users/:id/final': both('final-security'),
  'POST /api/v1/admin/users/:id/final-reset': both('final-security'),
  'POST /api/v1/admin/certificates/:id/revoke': both('final-security'),
  'POST /api/v1/admin/imports': both('imports-api'),
  'GET /api/v1/admin/imports/:id': both('imports-api'),
  'POST /api/v1/admin/imports/:id/commit': both('imports-api'),
  'GET /api/v1/platform/tenants': both('tenants-state'),
  'POST /api/v1/platform/tenants': both('tenants-state'),
  'PUT /api/v1/platform/tenants/:id': both('tenants-state'),
  'POST /api/v1/platform/tenants/:id/disable': both('tenants-state'),
  'POST /api/v1/platform/tenants/:id/enable': both('tenants-state'),
  'GET /api/v1/platform/audit': both('audit-api'),
  'GET /api/v1/platform/content/:kind': both('content-security'),
  'POST /api/v1/platform/content/:kind': both('content-security'),
  'GET /api/v1/platform/content/:kind/:id': both('content-security'),
  'PUT /api/v1/platform/content/:kind/:id': both('content-security'),
  'DELETE /api/v1/platform/content/:kind/:id': both('content-security'),
  'POST /api/v1/platform/content/:kind/:id/archive': both('content-security'),
  'PUT /api/v1/platform/content/:kind/order': both('content-security'),
  'POST /api/v1/platform/content/publish': both('content-security'),
};

test('FR-03 / rule 7: docs/api/openapi.json documents exactly the registered routes, with no problems', async () => {
  const r = await check(OPENAPI);
  assert.deepEqual(
    { missing: r.missing, extra: r.extra, problems: r.problems },
    { missing: [], extra: [], problems: [] },
  );
  assert.ok(r.total >= 60, `${r.total} routes`);
});

test('FR-03 / rule 7: every non-public /api/v1 route has a registered cross-bank and permission test; no stale entries', async () => {
  const api = (await registeredRoutes()).filter((x) => x.split(' ')[1]?.startsWith('/api/v1/'));
  const guarded = api.filter((x) => !PUBLIC.has(x));
  const unlisted = guarded.filter((x) => !(x in ISOLATION));
  assert.deepEqual(unlisted, [], 'routes without a rule-7 entry (add the tests, then the entry)');
  const stale = Object.keys(ISOLATION).filter((x) => !guarded.includes(x));
  assert.deepEqual(stale, [], 'entries for routes that are not registered');
  assert.deepEqual(
    [...PUBLIC].filter((x) => !api.includes(x)),
    [],
    'public list matches real routes',
  );
  for (const [route, files] of Object.entries(ISOLATION)) {
    for (const file of [files.crossBank, files.permission]) {
      assert.ok(existsSync(new URL(file, ROOT)), `${route}: ${file} exists`);
    }
  }
});

/** The test file's text plus the local helpers it imports directly (where URL constants live). */
function sourceWithHelpers(file: string): string {
  const abs = fileURLToPath(new URL(file, ROOT));
  let text = readFileSync(abs, 'utf8');
  for (const m of text.matchAll(/from '(\.\/[\w-]+\.ts)'/g)) {
    text += `\n${readFileSync(path.join(path.dirname(abs), m[1] as string), 'utf8')}`;
  }
  return text;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Literal path segments (after /api/v1) or the method that `file` never mentions. O(file size). */
function missingRefs(route: string, file: string): string[] {
  const [method = '', url = ''] = route.split(' ');
  const text = sourceWithHelpers(file);
  const segs = url
    .replace('/api/v1/', '')
    .split('/')
    .filter((s) => !s.startsWith(':'));
  const miss = segs.filter((s) => !new RegExp(`/${escapeRe(s)}(?![\\w-])`).test(text));
  if (method !== 'GET' && !text.includes(`'${method}'`)) miss.push(method);
  return miss;
}

test('FR-03 / rule 7: each registered test file references its route (every path segment, and the method of a write)', () => {
  const missing: string[] = [];
  for (const [route, files] of Object.entries(ISOLATION)) {
    for (const file of new Set([files.crossBank, files.permission])) {
      const miss = missingRefs(route, file);
      if (miss.length > 0) missing.push(`${route} -> ${file}: ${miss.join(', ')}`);
    }
  }
  assert.deepEqual(missing, []);
});

test('FR-03 / rule 7: the reference check refuses a route mapped to an unrelated test file', () => {
  assert.deepEqual(missingRefs('GET /api/v1/reports/export', I('session')), ['reports', 'export']);
  assert.deepEqual(missingRefs('DELETE /api/v1/me', I('session')), ['DELETE']);
  assert.deepEqual(missingRefs('GET /api/v1/reports/export', I('report-export')), []);
});
