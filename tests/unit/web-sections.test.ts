// FIX-28 (D2-14) / NFR-11: the LCP of the signed-in pages waited on a chain session → section
// chunk → section data (→ paint). Once /session answers, the app now starts the section's chunk
// and its first GET together (preloadSection), and the view's own GET takes that answer instead of
// asking again (prefetch, once, within 10 s). Against a fake fetch; views are injected.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { prefetch, request } from '../../apps/web/src/lib/api.ts';
import { loadHome } from '../../apps/web/src/lib/home.ts';
import { FIRST_DATA, loadSection, preloadSection } from '../../apps/web/src/lib/sections.ts';

const realFetch = globalThis.fetch;
const realNow = Date.now;
let calls: string[] = [];
function fakeFetch(status = 200, body: unknown = { ok: 1 }) {
  calls = [];
  globalThis.fetch = (async (input: string) => {
    calls.push(input);
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}
afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
});

test('NFR-11: a prefetched GET is answered once from the prefetch, then from the network again', async () => {
  fakeFetch();
  prefetch('/learn/home');
  assert.deepEqual(calls, ['/api/v1/learn/home']);
  const first = await request('/learn/home');
  assert.deepEqual(first, { ok: true, status: 200, data: { ok: 1 } });
  assert.equal(calls.length, 1, 'served by the prefetch');
  await request('/learn/home');
  assert.equal(calls.length, 2, 'used once only');
});

test('NFR-11: a prefetch is not reused for another path, a write, or after 10 s (BVA 9.999 / 10 s)', async () => {
  fakeFetch();
  prefetch('/learn/home');
  await request('/learn/other');
  await request('/learn/home', { method: 'POST', body: {} });
  assert.equal(calls.length, 3, 'other path and POST go to the network');
  const t0 = realNow();
  for (const [age, reused] of [
    [9_999, true],
    [10_000, false],
  ] as const) {
    fakeFetch();
    Date.now = () => t0;
    prefetch('/learn/home');
    Date.now = () => t0 + age;
    await request('/learn/home');
    assert.equal(calls.length, reused ? 1 : 2, `age ${age} ms`);
  }
});

test('NFR-11: a failed prefetch is handed over as it is (401 included), never retried silently', async () => {
  fakeFetch(401, { type: 'about:blank' });
  prefetch('/reports/summary');
  const res = await request('/reports/summary');
  assert.deepEqual(res, { ok: false, error: { kind: 'unauthorized' } });
  assert.equal(calls.length, 1);
});

test('NFR-11: FIRST_DATA is exactly the first GET the home view sends; only home is prefetched', async () => {
  const seen: string[] = [];
  const spy = async (input: string) => {
    seen.push(input.replace('/api/v1', ''));
    return new Response('{}', { status: 500 });
  };
  await loadHome(spy);
  assert.deepEqual(seen, [FIRST_DATA.home]);
  // Reports and audit paint their largest element before any data: no prefetch for them.
  assert.deepEqual(Object.keys(FIRST_DATA), ['home']);
});

const cases: Array<
  [string, 'trainee' | 'manager' | 'bank_admin' | 'platform_admin', string, string, string | null]
> = [
  ['trainee, no hash → home', 'trainee', '', 'home', '/learn/home'],
  ['trainee, #/units → units (no data prefetch)', 'trainee', '#/units', 'units', null],
  ['manager, no hash → branch board, chunk only', 'manager', '', 'branch', null],
  ['manager, #/reports, chunk only', 'manager', '#/reports', 'reports', null],
  ['bank admin, #/reports, chunk only', 'bank_admin', '#/reports', 'reports', null],
  ['platform admin, #/audit, chunk only', 'platform_admin', '#/audit', 'audit', null],
  ['trainee asking for #/audit → own default (home)', 'trainee', '#/audit', 'home', '/learn/home'],
];
for (const [label, role, hash, key, data] of cases) {
  test(`NFR-11: preloadSection ${label}`, () => {
    const loads: string[] = [];
    const fetches: string[] = [];
    const fonts: string[] = [];
    preloadSection(role, hash, {
      load: (k) => {
        loads.push(k);
      },
      prefetch: (p) => fetches.push(p),
      font: (f) => fonts.push(f),
    });
    assert.deepEqual(loads, [key]);
    assert.deepEqual(fetches, data ? [data] : []);
    // Only the home's phrase of the day (Montserrat 700) is asked for with the data.
    assert.deepEqual(fonts, key === 'home' ? ['700 19px Montserrat'] : []);
  });
}

test('NFR-11: loadSection memoises one load per section; a failed load gives null and may retry', async () => {
  let n = 0;
  const ok = () => {
    n++;
    return Promise.resolve(() => null);
  };
  const a = loadSection('x-ok', ok);
  const b = loadSection('x-ok', ok);
  assert.equal(a, b);
  assert.equal(typeof (await a), 'function');
  assert.equal(n, 1);
  let tries = 0;
  const bad = () => {
    tries++;
    return Promise.reject(new Error('chunk gone'));
  };
  assert.equal(await loadSection('x-bad', bad), null);
  assert.equal(await loadSection('x-bad', bad), null);
  assert.equal(tries, 2, 'a failure is not memoised');
  assert.equal(await loadSection('no-such-view'), undefined);
});
