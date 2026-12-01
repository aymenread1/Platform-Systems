// T-06 / FR-01, FR-02, FR-23 (UI): API client error mapping, the global 401 handler and the
// sign-in calls, against a fake fetch.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { PRIVACY_ACK_REQUIRED, PRIVACY_VERSION } from '@beh/shared';
import {
  type ApiError,
  classify,
  type FetchLike,
  request,
  setUnauthorizedHandler,
} from '../../apps/web/src/lib/api.ts';
import {
  ackPrivacy,
  errorText,
  fetchMe,
  fetchSession,
  requestCode,
  signOut,
  TEXT,
  verifyCode,
} from '../../apps/web/src/lib/auth.ts';

const NOW = Date.parse('2026-12-01T08:00:00Z');
const TENANT = '7d4c9a3e-1f2b-4c5d-8e9f-0a1b2c3d4e5f';

interface Call {
  url: string;
  init: RequestInit;
}
function fake(status: number, body?: string, headers: Record<string, string> = {}) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return new Response(status === 204 ? null : (body ?? null), { status, headers });
  };
  return { calls, fetchImpl };
}
const json = { 'content-type': 'application/json' };
const problem = { 'content-type': 'application/problem+json' };

let unauthorized = 0;
setUnauthorizedHandler(() => unauthorized++);
afterEach(() => {
  unauthorized = 0;
});

test('FR-01: classify decision table — status × problem type', () => {
  const cases: Array<[number, string | undefined, ApiError['kind']]> = [
    [400, undefined, 'invalid'],
    [401, undefined, 'unauthorized'],
    [401, PRIVACY_ACK_REQUIRED, 'unauthorized'],
    [403, undefined, 'forbidden'],
    [403, 'about:blank', 'forbidden'],
    [403, PRIVACY_ACK_REQUIRED, 'privacy'],
    [404, undefined, 'notFound'],
    [409, undefined, 'invalid'],
    [422, undefined, 'invalid'],
    [428, undefined, 'invalid'],
    [429, undefined, 'limited'],
    [430, undefined, 'invalid'],
    [499, undefined, 'invalid'],
    [500, undefined, 'server'],
    [502, undefined, 'server'],
    [503, undefined, 'server'],
    [599, undefined, 'server'],
    [399, undefined, 'server'],
    [302, undefined, 'server'],
  ];
  for (const [status, type, kind] of cases) {
    assert.equal(classify(status, null, type, NOW).kind, kind, `${status} ${type}`);
  }
  assert.deepEqual(classify(429, '42', undefined, NOW), { kind: 'limited', retryAfter: 42 });
  assert.deepEqual(classify(429, null, undefined, NOW), { kind: 'limited', retryAfter: 60 });
});

test('FR-02: pairwise — status class × session flag × body kind; the handler fires only for a session 401', async () => {
  const cases: Array<[number, boolean, 'json' | 'problem' | 'none', boolean, boolean]> = [
    // status, session, body, ok, handler fired
    [200, true, 'json', true, false],
    [200, false, 'none', true, false],
    [204, true, 'none', true, false],
    [401, true, 'problem', false, true],
    [401, false, 'problem', false, false],
    [401, true, 'none', false, true],
    [403, true, 'problem', false, false],
    [429, false, 'problem', false, false],
    [500, true, 'none', false, false],
    [500, false, 'json', false, false],
  ];
  for (const [status, session, body, ok, fired] of cases) {
    unauthorized = 0;
    const payload = body === 'none' ? undefined : JSON.stringify({ type: 'about:blank', status });
    const headers = body === 'json' ? json : body === 'problem' ? problem : {};
    const { fetchImpl } = fake(status, payload, headers);
    const res = await request('/x', { session }, fetchImpl);
    assert.equal(res.ok, ok, `${status} ${session} ${body}`);
    assert.equal(unauthorized, fired ? 1 : 0, `${status} ${session} ${body}`);
  }
});

test('FR-01: request sends JSON with same-origin credentials, parses JSON bodies', async () => {
  const { calls, fetchImpl } = fake(200, '{"a":1}', json);
  const res = await request('/p', { method: 'POST', body: { x: 1 } }, fetchImpl);
  assert.deepEqual(res, { ok: true, status: 200, data: { a: 1 } });
  assert.equal(calls[0]?.url, '/api/v1/p');
  assert.equal(calls[0]?.init.method, 'POST');
  assert.equal(calls[0]?.init.credentials, 'same-origin');
  assert.equal(calls[0]?.init.body, '{"x":1}');
  assert.deepEqual(calls[0]?.init.headers, { 'content-type': 'application/json' });

  const get = fake(200, '{}', json);
  await request('/g', {}, get.fetchImpl);
  assert.equal(get.calls[0]?.init.method, 'GET');
  assert.equal(get.calls[0]?.init.body, undefined);
});

test('FR-01: network failure and a broken JSON body never throw', async () => {
  const down: FetchLike = async () => {
    throw new TypeError('Failed to fetch');
  };
  assert.deepEqual(await request('/x', {}, down), { ok: false, error: { kind: 'network' } });
  const broken = fake(200, '{not json', json);
  assert.deepEqual(await request('/x', {}, broken.fetchImpl), {
    ok: false,
    error: { kind: 'server' },
  });
});

test('FR-23: a privacy 403 is told apart from a role 403', async () => {
  const body = JSON.stringify({ type: PRIVACY_ACK_REQUIRED, status: 403 });
  const gated = await request('/x', {}, fake(403, body, problem).fetchImpl);
  assert.deepEqual(gated, { ok: false, error: { kind: 'privacy' } });
  const typeNotString = await request('/x', {}, fake(403, '{"type":5}', problem).fetchImpl);
  assert.deepEqual(typeNotString, { ok: false, error: { kind: 'forbidden' } });
});

test('FR-01: 429 carries the Retry-After wait', async () => {
  const res = await request(
    '/x',
    {},
    fake(429, '{}', { ...problem, 'retry-after': '120' }).fetchImpl,
  );
  assert.equal(res.ok, false);
  assert.deepEqual(!res.ok && res.error, { kind: 'limited', retryAfter: 120 });
});

test('FR-01: fetchMe validates /me with the shared schema', async () => {
  const good = { role: 'trainee', tenantId: TENANT, privacyAcked: false };
  assert.deepEqual(await fetchMe(true, fake(200, JSON.stringify(good), json).fetchImpl), {
    ok: true,
    value: good,
  });
  for (const bad of [
    { role: 'root', tenantId: null, privacyAcked: true },
    { role: 'trainee' },
    [],
  ]) {
    const res = await fetchMe(true, fake(200, JSON.stringify(bad), json).fetchImpl);
    assert.deepEqual(res, { ok: false, error: { kind: 'server' } });
  }
  // First load: a 401 means "not signed in", not "session ended".
  await fetchMe(false, fake(401, '{}', problem).fetchImpl);
  assert.equal(unauthorized, 0);
  await fetchMe(true, fake(401, '{}', problem).fetchImpl);
  assert.equal(unauthorized, 1);
});

test('FR-02: fetchSession — signed out is a value (null), not a 401; answers are schema-checked', async () => {
  const good = { role: 'manager', tenantId: TENANT, privacyAcked: true };
  const signedIn = fake(200, JSON.stringify({ me: good }), json);
  assert.deepEqual(await fetchSession(signedIn.fetchImpl), { ok: true, value: good });
  assert.equal(signedIn.calls[0]?.url, '/api/v1/session');
  assert.deepEqual(await fetchSession(fake(200, '{"me":null}', json).fetchImpl), {
    ok: true,
    value: null,
  });
  for (const bad of [{}, { me: { role: 'root' } }, { me: null, extra: 1 }, null]) {
    const res = await fetchSession(fake(200, JSON.stringify(bad), json).fetchImpl);
    assert.deepEqual(res, { ok: false, error: { kind: 'server' } }, JSON.stringify(bad));
  }
  assert.deepEqual(await fetchSession(fake(503, '{}', problem).fetchImpl), {
    ok: false,
    error: { kind: 'server' },
  });
  assert.equal(unauthorized, 0);
});

test('FR-01: sign-in calls send the right bodies; their 401 is a wrong code, not a lost session', async () => {
  const req = fake(202, '{"status":"accepted"}', json);
  assert.deepEqual(await requestCode('a@bank.sa', req.fetchImpl), { ok: true, value: null });
  assert.equal(req.calls[0]?.url, '/api/v1/auth/otp/request');
  assert.equal(req.calls[0]?.init.body, '{"email":"a@bank.sa"}');

  const ver = fake(401, '{}', problem);
  const res = await verifyCode('a@bank.sa', '123456', ver.fetchImpl);
  assert.deepEqual(res, { ok: false, error: { kind: 'unauthorized' } });
  assert.equal(ver.calls[0]?.init.body, '{"email":"a@bank.sa","code":"123456"}');
  assert.equal(unauthorized, 0);
  assert.deepEqual(await verifyCode('a@bank.sa', '123456', fake(200, '{}', json).fetchImpl), {
    ok: true,
    value: null,
  });
  assert.equal((await requestCode('a', fake(422, '{}', problem).fetchImpl)).ok, false);
});

test('FR-23/FR-02: privacy ack sends the current version; sign-out reports failures', async () => {
  const ack = fake(204);
  assert.deepEqual(await ackPrivacy(ack.fetchImpl), { ok: true, value: null });
  assert.equal(ack.calls[0]?.url, '/api/v1/me/privacy-ack');
  assert.equal(ack.calls[0]?.init.body, JSON.stringify({ version: PRIVACY_VERSION }));
  assert.equal((await ackPrivacy(fake(422, '{}', problem).fetchImpl)).ok, false);

  const out = fake(204);
  assert.deepEqual(await signOut(out.fetchImpl), { ok: true, value: null });
  assert.equal(out.calls[0]?.url, '/api/v1/auth/logout');
  assert.equal(out.calls[0]?.init.method, 'POST');
  assert.deepEqual(await signOut(fake(500).fetchImpl), { ok: false, error: { kind: 'server' } });
});

test('FR-01: every error kind has an Arabic message; limited shows m:ss', () => {
  const cases: Array<[ApiError, string]> = [
    [{ kind: 'unauthorized' }, TEXT.wrongCode],
    [{ kind: 'network' }, TEXT.network],
    [{ kind: 'invalid' }, TEXT.invalid],
    [{ kind: 'forbidden' }, TEXT.forbidden],
    [{ kind: 'privacy' }, TEXT.forbidden],
    [{ kind: 'notFound' }, TEXT.forbidden],
    [{ kind: 'server' }, TEXT.server],
    [{ kind: 'limited', retryAfter: 90 }, 'محاولات كثيرة. حاول مجددًا بعد 1:30.'],
  ];
  for (const [error, text] of cases) assert.equal(errorText(error), text, error.kind);
});
