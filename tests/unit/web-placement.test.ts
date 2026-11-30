// T-08 / FR-08 (UI): the placement client — API calls against a fake fetch, the answer sheet
// (state transitions as a table, plus a property: the payload exists exactly when every question
// is answered), error handling per status, dates, and speechSynthesis detection.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PLACEMENT_RETAKE_WAIT, PLACEMENT_STALE, type PlacementPublicQuestion } from '@beh/shared';
import fc from 'fast-check';
import { classify, type FetchLike } from '../../apps/web/src/lib/api.ts';
import {
  answeredCount,
  back,
  choose,
  formatDate,
  LEVEL_TEXT,
  loadPlacement,
  sendPlacement,
  startSheet,
  submitError,
  toPayload,
} from '../../apps/web/src/lib/placement.ts';
import { canSpeak, speak } from '../../apps/web/src/lib/speech.ts';

const KEY = '0b7e3c1a-5d2f-4a6b-8c9d-1e2f3a4b5c6d';
const Q = (i: number): PlacementPublicQuestion => ({
  id: `00000000-0000-4000-8000-00000000000${i}`,
  version: 1,
  text: `Question ${i}?`,
  options: ['a', 'b', 'c'],
});
const QS = [Q(1), Q(2), Q(3)];
const STATUS = { official: null, latest: null, attempts: 0, canAttempt: true, nextAttemptAt: null };

function fake(status: number, body: unknown, headers: Record<string, string> = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const type = status >= 400 ? 'application/problem+json' : 'application/json';
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': type, ...headers },
    });
  };
  return { calls, fetchImpl };
}

test('FR-08: loadPlacement — valid view, malformed view → server, HTTP errors passed through', async () => {
  const ok = fake(200, { questions: QS, status: STATUS });
  const res = await loadPlacement(ok.fetchImpl);
  assert.ok(res.ok);
  assert.equal(ok.calls[0]?.url, '/api/v1/learn/placement');
  // A body carrying an answer field fails the strict schema: the client never accepts it.
  const leaky = fake(200, { questions: [{ ...Q(1), correct: 0 }], status: STATUS });
  assert.deepEqual(await loadPlacement(leaky.fetchImpl), { ok: false, error: { kind: 'server' } });
  const denied = await loadPlacement(fake(403, { type: 'about:blank' }).fetchImpl);
  assert.deepEqual(denied, { ok: false, error: { kind: 'forbidden' } });
});

test('FR-08: sendPlacement — POSTs the body; 201 parsed; malformed → server; 409 stale → conflict', async () => {
  const body = { idemKey: KEY, answers: [{ questionId: Q(1).id, version: 1, answerIndex: 2 }] };
  const result = {
    id: KEY,
    score: 35,
    level: 'B1',
    at: '2026-12-01T08:00:00.000Z',
    official: true,
  };
  const ok = fake(201, result);
  assert.deepEqual(await sendPlacement(body, ok.fetchImpl), { ok: true, value: result });
  assert.equal(ok.calls[0]?.init.method, 'POST');
  assert.deepEqual(JSON.parse(String(ok.calls[0]?.init.body)), body);
  const bad = await sendPlacement(body, fake(201, { ...result, score: 101 }).fetchImpl);
  assert.deepEqual(bad, { ok: false, error: { kind: 'server' } });
  const stale = await sendPlacement(body, fake(409, { type: PLACEMENT_STALE }).fetchImpl);
  assert.deepEqual(stale, { ok: false, error: { kind: 'conflict', type: PLACEMENT_STALE } });
});

test('FR-08: classify — 409 with a problem type is a conflict, a plain 409 stays invalid', () => {
  const now = Date.now();
  assert.deepEqual(classify(409, null, PLACEMENT_STALE, now), {
    kind: 'conflict',
    type: PLACEMENT_STALE,
  });
  assert.equal(classify(409, null, 'about:blank', now).kind, 'invalid');
  assert.equal(classify(409, null, undefined, now).kind, 'invalid');
  assert.equal(classify(429, '60', PLACEMENT_RETAKE_WAIT, now).kind, 'limited');
});

test('FR-08: sheet transitions — choose advances, back retreats, review is index = n', () => {
  let s = startSheet(3, KEY);
  assert.deepEqual(s, { idemKey: KEY, answers: [null, null, null], index: 0 });
  assert.deepEqual(back(s), s, 'back at the first question stays');
  s = choose(s, 2);
  assert.deepEqual(s.answers, [2, null, null]);
  assert.equal(s.index, 1);
  s = back(s);
  assert.equal(s.index, 0);
  s = choose(s, 0); // changing an answer keeps the others
  s = choose(s, 1);
  s = choose(s, 2);
  assert.deepEqual(s, { idemKey: KEY, answers: [0, 1, 2], index: 3 });
  assert.equal(choose(s, 1), s, 'choosing on the review step changes nothing');
  assert.equal(answeredCount(s), 3);
  assert.deepEqual(toPayload(QS, s), {
    idemKey: KEY,
    answers: QS.map((q, i) => ({ questionId: q.id, version: 1, answerIndex: i })),
  });
});

test('FR-08: toPayload — null for an incomplete sheet, a size mismatch or no questions', () => {
  assert.equal(toPayload(QS, startSheet(3, KEY)), null);
  assert.equal(toPayload(QS, { idemKey: KEY, answers: [0, 1], index: 2 }), null);
  assert.equal(toPayload([], { idemKey: KEY, answers: [], index: 0 }), null);
  assert.equal(toPayload(QS, { idemKey: KEY, answers: [0, null, 1], index: 3 }), null);
});

test('FR-08: property — the payload exists exactly when every question is answered', () => {
  fc.assert(
    fc.property(
      fc.array(fc.option(fc.nat({ max: 2 }), { nil: null }), { minLength: 1, maxLength: 12 }),
      (answers) => {
        const qs = answers.map((_, i) => Q(i % 10));
        const payload = toPayload(qs, { idemKey: KEY, answers, index: answers.length });
        assert.equal(
          payload !== null,
          answers.every((a) => a !== null),
        );
        if (payload) assert.equal(payload.idemKey, KEY);
      },
    ),
    { numRuns: 300 },
  );
});

test('FR-08: submitError — decision table of error kind → message and reload', () => {
  const table: Array<[Parameters<typeof submitError>[0], boolean, RegExp]> = [
    [{ kind: 'conflict', type: PLACEMENT_STALE }, true, /تحديث/],
    [{ kind: 'conflict', type: 'urn:other' }, true, /أعد تحميل/],
    [{ kind: 'limited', retryAfter: 60 }, true, /لا يمكن/],
    [{ kind: 'invalid' }, true, /غير مكتملة/],
    [{ kind: 'network' }, false, /محفوظة/],
    [{ kind: 'server' }, false, /غير متوقع/],
    [{ kind: 'forbidden' }, false, /غير متوقع/],
  ];
  for (const [error, reload, text] of table) {
    const out = submitError(error);
    assert.equal(out.reload, reload, error.kind);
    assert.match(out.text, text, error.kind);
  }
});

test('FR-08: texts — a sentence per level; dates in Arabic with Western digits (Riyadh time)', () => {
  for (const level of ['A2', 'B1', 'B2', 'C1'] as const) assert.ok(LEVEL_TEXT[level].length > 10);
  const d = formatDate('2026-12-31T22:00:00.000Z'); // already 1 January in Riyadh (UTC+3)
  assert.match(d, /2027/);
  assert.match(d, /\b1\b/);
  assert.doesNotMatch(d, /[٠-٩]/);
});

test('FR-08: listening — hidden without speechSynthesis; speaks en-GB at 0.92 when present', () => {
  assert.equal(canSpeak({}), false);
  assert.equal(speak({}, 'hello'), false);
  const spoken: Array<{ text: string; lang: string; rate: number }> = [];
  let cancelled = 0;
  class Utterance {
    text: string;
    lang = '';
    rate = 1;
    constructor(text: string) {
      this.text = text;
    }
  }
  const win = {
    speechSynthesis: {
      cancel: () => cancelled++,
      speak: (u: unknown) => spoken.push(u as Utterance),
    },
    SpeechSynthesisUtterance: Utterance,
  };
  assert.equal(canSpeak(win), true);
  assert.equal(canSpeak({ speechSynthesis: win.speechSynthesis }), false);
  assert.equal(speak(win, 'One thousand five hundred.'), true);
  assert.equal(cancelled, 1);
  assert.deepEqual(
    spoken.map((u) => ({ ...u })),
    [{ text: 'One thousand five hundred.', lang: 'en-GB', rate: 0.92 }],
  );
});
