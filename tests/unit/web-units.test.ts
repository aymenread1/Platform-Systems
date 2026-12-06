// T-09 / FR-09 (UI): the units client — API calls against a fake fetch (valid, malformed, HTTP
// errors), the quiz sheet (pick and payload as tables, plus a property: the payload exists exactly
// when every question is answered), the correction marks, the feedback text and error handling.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QUIZ_STALE, type QuizPublicQuestion, type QuizResult } from '@beh/shared';
import fc from 'fast-check';
import type { FetchLike } from '../../apps/web/src/lib/api.ts';
import {
  emptyAnswers,
  loadUnit,
  loadUnits,
  markOf,
  pick,
  quizError,
  quizPayload,
  resultText,
  sendQuiz,
  unitNumber,
} from '../../apps/web/src/lib/units.ts';

const ID = (i: number) => `00000000-0000-4000-8000-00000000000${i}`;
const KEY = '0b7e3c1a-5d2f-4a6b-8c9d-1e2f3a4b5c6d';
const Q = (i: number): QuizPublicQuestion => ({
  id: ID(i),
  version: 1,
  text: `Q${i}?`,
  options: ['a', 'b', 'c'],
});
const QS = [Q(1), Q(2), Q(3)];
const SUMMARY = {
  id: ID(9),
  version: 1,
  position: 1,
  title_en: 'First',
  title_ar: 'الأولى',
  objectives_ar: 'أهداف',
  completed: false,
  completedAt: null,
  attempts: 0,
  best: null,
  last: null,
};
const RESULT: QuizResult = {
  id: KEY,
  unitId: ID(9),
  right: 1,
  total: 3,
  passed: false,
  completed: false,
  corrections: QS.map((q) => ({ questionId: q.id, chosen: 0, rightIndex: 1 })),
  at: new Date(0).toISOString(),
};

function fake(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const type = status >= 400 ? 'application/problem+json' : 'application/json';
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });
  };
  return { calls, fetchImpl };
}

test('FR-09: loadUnits / loadUnit / sendQuiz — valid, malformed → server, HTTP errors passed on', async () => {
  const list = fake(200, { units: [SUMMARY] });
  const l = await loadUnits(list.fetchImpl);
  assert.ok(l.ok && l.value.units[0]?.title_en === 'First');
  assert.equal(list.calls[0]?.url, '/api/v1/learn/units');

  const detail = fake(200, {
    ...SUMMARY,
    phrases: [{ id: ID(8), en: 'Hi', ar: 'مرحبًا' }],
    questions: QS,
  });
  const d = await loadUnit(ID(9), detail.fetchImpl);
  assert.ok(d.ok && d.value.questions.length === 3);
  assert.equal(detail.calls[0]?.url, `/api/v1/learn/units/${ID(9)}`);
  // An answer field in a question is rejected, not shown.
  const leaky = fake(200, { ...SUMMARY, phrases: [], questions: [{ ...Q(1), correct: 0 }] });
  assert.deepEqual(await loadUnit(ID(9), leaky.fetchImpl), {
    ok: false,
    error: { kind: 'server' },
  });

  const post = fake(201, RESULT);
  const body = { idemKey: KEY, answers: [{ questionId: ID(1), version: 1, answerIndex: 0 }] };
  const s = await sendQuiz(ID(9), body, post.fetchImpl);
  assert.ok(s.ok && s.value.right === 1);
  assert.equal(post.calls[0]?.url, `/api/v1/learn/units/${ID(9)}/quiz-attempts`);
  assert.equal(post.calls[0]?.init.method, 'POST');
  assert.deepEqual(JSON.parse(String(post.calls[0]?.init.body)), body);

  assert.deepEqual(await loadUnits(fake(200, { units: 'x' }).fetchImpl), {
    ok: false,
    error: { kind: 'server' },
  });
  assert.deepEqual(await loadUnit('x', fake(404, {}).fetchImpl), {
    ok: false,
    error: { kind: 'notFound' },
  });
  const stale = await sendQuiz(ID(9), body, fake(409, { type: QUIZ_STALE }).fetchImpl);
  assert.deepEqual(stale, { ok: false, error: { kind: 'conflict', type: QUIZ_STALE } });
});

test('FR-09: pick and quizPayload — decision table', () => {
  const a0 = emptyAnswers(3);
  assert.deepEqual(a0, [null, null, null]);
  assert.deepEqual(pick(a0, 1, 2), [null, 2, null]);
  assert.equal(pick(a0, -1, 0), a0);
  assert.equal(pick(a0, 3, 0), a0);
  const table: Array<
    [string, readonly QuizPublicQuestion[], ReadonlyArray<number | null>, boolean]
  > = [
    ['all answered', QS, [0, 1, 2], true],
    ['one missing', QS, [0, null, 2], false],
    ['none answered', QS, [null, null, null], false],
    ['length mismatch', QS, [0, 1], false],
    ['no questions', [], [], false],
  ];
  for (const [name, qs, answers, ok] of table) {
    const out = quizPayload(qs, answers, KEY);
    assert.equal(out !== null, ok, name);
  }
  assert.deepEqual(quizPayload(QS, [0, 1, 2], KEY), {
    idemKey: KEY,
    answers: QS.map((q, i) => ({ questionId: q.id, version: 1, answerIndex: i })),
  });
});

test('FR-09: property — the payload exists exactly when every question is answered', () => {
  fc.assert(
    fc.property(
      fc.array(fc.option(fc.nat({ max: 2 })), { minLength: 1, maxLength: 3 }),
      (picks) => {
        const qs = QS.slice(0, picks.length);
        const out = quizPayload(qs, picks, KEY);
        assert.equal(
          out !== null,
          picks.every((p) => p !== null),
        );
      },
    ),
  );
});

test('FR-09: correction marks — right option, wrong choice, others; none before grading', () => {
  const c = { questionId: ID(1), chosen: 0, rightIndex: 2 };
  assert.deepEqual(
    [0, 1, 2].map((j) => markOf(c, j)),
    ['wrong', 'none', 'right'],
  );
  const same = { ...c, chosen: 2 };
  assert.deepEqual(
    [0, 1, 2].map((j) => markOf(same, j)),
    ['none', 'none', 'right'],
  );
  assert.equal(markOf(undefined, 0), 'none');
});

test('FR-09: feedback text — passed, completed earlier, not completed; unit numbers', () => {
  assert.equal(
    resultText({ ...RESULT, right: 2, passed: true, completed: true }),
    '2 من 3 إجابات صحيحة. أُضيفت الوحدة إلى المكتملة.',
  );
  assert.match(resultText({ ...RESULT, completed: true }), /مكتملة من محاولة سابقة/);
  assert.match(resultText(RESULT), /^1 من 3 إجابات صحيحة\. راجع العبارات وأعد المحاولة\.$/);
  assert.deepEqual([1, 9, 10].map(unitNumber), ['01', '09', '10']);
});

test('FR-09: quizError — each error kind → text and whether to reload the unit', () => {
  const table: Array<[Parameters<typeof quizError>[0], boolean, RegExp]> = [
    [{ kind: 'conflict', type: QUIZ_STALE }, true, /تم تحديث/],
    [{ kind: 'conflict', type: 'urn:other' }, true, /تعذّر حفظ/],
    [{ kind: 'notFound' }, true, /لم تعد/],
    [{ kind: 'invalid' }, true, /غير صالحة/],
    [{ kind: 'network' }, false, /الاتصال/],
    [{ kind: 'server' }, false, /غير متوقع/],
  ];
  for (const [error, reload, text] of table) {
    const out = quizError(error);
    assert.equal(out.reload, reload, error.kind);
    assert.match(out.text, text, error.kind);
  }
});
