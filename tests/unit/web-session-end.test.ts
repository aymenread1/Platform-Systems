// Gate cycle 2 delta M2 / L4 (FR-02, critical): what the browser does when a session ends.
// M2: a 401 that lands after the user signed out keeps «signed out»; a 401 in any other phase
// shows «expired». L4: a prefetched answer (FIX-28) belongs to the session that asked for it, so
// sign-out, a new sign-in (user switch) and a 401 drop it. Against a fake fetch.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { prefetch, request, setUnauthorizedHandler } from '../../apps/web/src/lib/api.ts';
import { noticeOnUnauthorized, signOut, TEXT, verifyCode } from '../../apps/web/src/lib/auth.ts';

const realFetch = globalThis.fetch;
let calls: string[] = [];
/** Answers `/api/v1<path>` with the status given for it, 200 otherwise. */
function fakeFetch(statusFor: Record<string, number> = {}) {
  calls = [];
  globalThis.fetch = (async (input: string) => {
    calls.push(input);
    const status = statusFor[input.replace('/api/v1', '')] ?? 200;
    return new Response(JSON.stringify(status === 200 ? { ok: 1 } : { type: 'about:blank' }), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}
afterEach(() => {
  globalThis.fetch = realFetch;
  setUnauthorizedHandler(() => undefined);
});

test('FR-02 (gate M2): a late 401 after sign-out keeps «signed out»; a 401 in any other phase → «expired»', () => {
  assert.equal(noticeOnUnauthorized('signin'), null, 'signed out already: notice unchanged');
  for (const phase of ['loading', 'offline', 'privacy', 'shell'] as const) {
    assert.equal(noticeOnUnauthorized(phase), TEXT.expired, phase);
  }
});

const steps: Array<[string, () => Promise<unknown>]> = [
  ['sign-out', () => signOut()],
  ['a new sign-in (user switch)', () => verifyCode('b@bank.test', '123456')],
];
for (const [label, step] of steps) {
  test(`FR-02 (gate L4): ${label} drops a pending prefetch; the next view asks the network`, async () => {
    fakeFetch();
    prefetch('/learn/home');
    await step();
    await request('/learn/home');
    assert.deepEqual(
      calls.filter((c) => c === '/api/v1/learn/home'),
      ['/api/v1/learn/home', '/api/v1/learn/home'],
    );
  });
}

test('FR-02 (gate L4): a 401 (session ended) drops every prefetch and calls the handler once', async () => {
  let ended = 0;
  setUnauthorizedHandler(() => ended++);
  fakeFetch({ '/admin/users': 401 });
  prefetch('/learn/home');
  await request('/admin/users');
  assert.equal(ended, 1);
  fakeFetch();
  await request('/learn/home');
  assert.deepEqual(calls, ['/api/v1/learn/home'], 'not taken from the old session');
});

test('FR-02 (gate L4): without an ending event the prefetch is still used (control)', async () => {
  fakeFetch();
  prefetch('/learn/home');
  await request('/learn/home');
  assert.equal(calls.length, 1);
});
