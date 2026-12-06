// T-19 / T-20 (FR-18, FR-19 UI): the browser client — calls (URL, method, body) against a fake
// fetch, the payload (answered only), the timer's clock offset, the displayed score (69.9 → 70%),
// and every state / error text as decision tables.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CERTIFICATE_KEY_RETIRED,
  CERTIFICATE_REVOKED,
  FINAL_CERTIFIED,
  FINAL_EXPIRED,
  FINAL_NO_ATTEMPTS,
  FINAL_NOT_ELIGIBLE,
  FINAL_UNAVAILABLE,
  type FinalAttempt,
  type FinalView,
} from '@beh/shared';
import type { ApiError, FetchLike } from '../../apps/web/src/lib/api.ts';
import {
  blockedText,
  finalErrorText,
  formatDateTime,
  loadAdminFinal,
  loadCertificate,
  loadFinal,
  localDeadline,
  resetFinal,
  revokeCertificate,
  sendFinal,
  shownScore,
  startFinal,
  toFinalPayload,
} from '../../apps/web/src/lib/final.ts';

const ID = '00000000-0000-4000-8000-000000000001';
const Q = (i: number) => ({
  id: `00000000-0000-4000-8000-00000000001${i}`,
  text: `Q${i}?`,
  options: ['a', 'b'],
});
const ATTEMPT: FinalAttempt = {
  id: ID,
  startedAt: '2026-12-01T08:00:00.000Z',
  deadlineAt: '2026-12-01T08:40:00.000Z',
  now: '2026-12-01T08:10:00.000Z',
  questions: [Q(1), Q(2), Q(3)],
};
const VIEW: FinalView = {
  completedUnits: 6,
  requiredUnits: 7,
  attemptsUsed: 0,
  attemptsLeft: 3,
  nextStartAt: null,
  blocked: null,
  open: null,
  last: null,
};
const RESULT = {
  id: ID,
  score: 69.9,
  level: 'B2',
  passed: false,
  submittedAt: '2026-12-01T08:20:00.000Z',
  certificate: null,
};

function fake(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
    });
  };
  return { calls, fetchImpl };
}

test('FR-18/FR-19: each call hits its URL with its method and body; a malformed answer → server', async () => {
  const cases = [
    [() => loadFinal, VIEW, '/api/v1/learn/final', 'GET', undefined],
    [() => startFinal, ATTEMPT, '/api/v1/learn/final/start', 'POST', undefined],
    [() => loadCertificate, { serial: 'x' }, '/api/v1/learn/certificate', 'GET', undefined],
  ] as const;
  for (const [fn, body, url, method] of cases) {
    const f = fake(200, body);
    await fn()(f.fetchImpl);
    assert.equal(f.calls[0]?.url, url);
    assert.equal(f.calls[0]?.init.method, method);
  }
  const s = fake(201, RESULT);
  const sent = await sendFinal(ID, { answers: [] }, s.fetchImpl);
  assert.ok(sent.ok);
  assert.equal(s.calls[0]?.url, `/api/v1/learn/final/${ID}/submit`);
  assert.equal(s.calls[0]?.init.body, '{"answers":[]}');
  const bad = await loadCertificate(fake(200, { serial: 'x' }).fetchImpl);
  assert.deepEqual(bad, { ok: false, error: { kind: 'server' } });
  const admin = { attemptsUsed: 3, attemptsLeft: 0, certificate: null };
  const a = fake(200, admin);
  assert.ok((await loadAdminFinal(ID, a.fetchImpl)).ok);
  assert.equal(a.calls[0]?.url, `/api/v1/admin/users/${ID}/final`);
  const r = fake(200, admin);
  assert.ok((await resetFinal(ID, r.fetchImpl)).ok);
  assert.deepEqual(
    [r.calls[0]?.url, r.calls[0]?.init.method],
    [`/api/v1/admin/users/${ID}/final-reset`, 'POST'],
  );
  const v = fake(200, { id: ID, serial: 'IC-BE-2026-000001', revoked: true });
  assert.ok((await revokeCertificate(ID, 'سبب', v.fetchImpl)).ok);
  assert.equal(v.calls[0]?.init.body, '{"reason":"سبب"}');
  const refused = await startFinal(fake(409, { type: FINAL_NO_ATTEMPTS }).fetchImpl);
  assert.deepEqual(refused, { ok: false, error: { kind: 'conflict', type: FINAL_NO_ATTEMPTS } });
});

test('FR-18: the payload carries the answered questions only, in drawn order', () => {
  assert.deepEqual(toFinalPayload(ATTEMPT, [1, null, 0]), {
    answers: [
      { questionId: Q(1).id, answerIndex: 1 },
      { questionId: Q(3).id, answerIndex: 0 },
    ],
  });
  assert.deepEqual(toFinalPayload(ATTEMPT, [null, null, null]), { answers: [] });
  assert.deepEqual(toFinalPayload(ATTEMPT, []), { answers: [] });
});

test('FR-18: the timer follows the server clock — a device 5 min fast still gets 30 min left', () => {
  const serverNow = Date.parse(ATTEMPT.now);
  const fast = serverNow + 5 * 60_000;
  assert.equal(localDeadline(ATTEMPT, fast) - fast, 30 * 60_000);
  assert.equal(localDeadline(ATTEMPT, serverNow) - serverNow, 30 * 60_000);
});

test('FR-19: displayed score is rounded — 69.9 shows 70% (the server still refuses the certificate)', () => {
  for (const [score, text] of [
    [0, '0%'],
    [69.4, '69%'],
    [69.9, '70%'],
    [70, '70%'],
    [100, '100%'],
  ] as const) {
    assert.equal(shownScore(score), text);
  }
});

test('FR-18: blockedText — one sentence per refusal reason, empty when a start is allowed', () => {
  assert.equal(blockedText(VIEW), '');
  assert.match(blockedText({ ...VIEW, blocked: 'units' }), /أكمل 7 وحدات.*أكملت 6/);
  assert.match(blockedText({ ...VIEW, blocked: 'attempts' }), /استنفدت المحاولات/);
  assert.match(
    blockedText({ ...VIEW, blocked: 'wait', nextStartAt: '2026-12-02T08:30:00.000Z' }),
    /2 ديسمبر 2026/,
  );
  assert.match(blockedText({ ...VIEW, blocked: 'certified' }), /صدرت شهادتك/);
  assert.match(formatDateTime('2026-12-02T08:30:00.000Z'), /11:30/);
});

test('FR-18/FR-19: finalErrorText — every problem type and error kind has its text', () => {
  const conflict = (type: string): ApiError => ({ kind: 'conflict', type });
  for (const [e, re] of [
    [conflict(FINAL_NOT_ELIGIBLE), /الوحدات المطلوبة/],
    [conflict(FINAL_NO_ATTEMPTS), /المحاولات الثلاث/],
    [conflict(FINAL_CERTIFIED), /صدرت شهادتك/],
    [conflict(FINAL_UNAVAILABLE), /غير متاح/],
    [conflict(FINAL_EXPIRED), /انتهى وقت/],
    [conflict(CERTIFICATE_REVOKED), /ملغاة بالفعل/],
    [conflict(CERTIFICATE_KEY_RETIRED), /رابط التحقق .* غير متاح/],
    [conflict('urn:other'), /تعذّر تنفيذ/],
    [{ kind: 'limited', retryAfter: 5 }, /24 ساعة/],
    [{ kind: 'network' }, /الاتصال/],
    [{ kind: 'notFound' }, /غير موجود/],
    [{ kind: 'invalid' }, /غير صالحة/],
    [{ kind: 'server' }, /غير متوقع/],
    [{ kind: 'forbidden' }, /صلاحية/],
  ] as Array<[ApiError, RegExp]>) {
    assert.match(finalErrorText(e), re, JSON.stringify(e));
  }
});
