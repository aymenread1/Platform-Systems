// T-11 / FR-11 (UI): the simulator client — API calls against a fake fetch (valid, leaky or
// malformed answers → server, HTTP errors), grouping by level, the play (record, the submission
// body as a decision table, plus a property: the body exists exactly when every step is checked
// and never carries picks), the verdict thresholds (BVA 59/60, 84/85) and error handling.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SCENARIO_RUN_CLOSED,
  SCENARIO_STALE,
  type ScenarioDetail,
  type ScenarioResult,
  type ScenarioRun,
  type ScenarioSummary,
} from '@beh/shared';
import fc from 'fast-check';
import type { FetchLike } from '../../apps/web/src/lib/api.ts';
import {
  byLevel,
  checkStep,
  GRADE_CLASS,
  GRADE_TEXT,
  loadScenario,
  loadScenarios,
  openRun,
  record,
  sendRun,
  simError,
  startPlay,
  stepIndex,
  submitBody,
  verdict,
} from '../../apps/web/src/lib/scenarios.ts';

const ID = (i: number) => `00000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`;
const KEY = ID(99);
const summary = (i: number, level: 'A2' | 'B1' | 'B2' | 'C1'): ScenarioSummary => ({
  id: ID(i),
  version: 1,
  position: i,
  slug: `s-${i}`,
  title_en: `Scenario ${i}`,
  title_ar: `موقف ${i}`,
  level,
  stepCount: 2,
  attempts: 0,
  best: null,
  last: null,
});
const step = (i: number) => ({
  id: ID(10 + i),
  version: 1,
  prompt: `Customer ${i}`,
  options: [
    { id: ID(20 + 2 * i), text: 'Good' },
    { id: ID(21 + 2 * i), text: 'Bad' },
  ],
});
const DETAIL: ScenarioDetail = { ...summary(1, 'B1'), steps: [step(0), step(1), step(2)] };
const fb = (i: number) => ({
  stepId: ID(10 + i),
  optionId: ID(20 + 2 * i),
  grade: 2 as const,
  feedback_ar: 'ممتاز',
});
const RUN_ID = ID(98);
const RUN: ScenarioRun = { runId: RUN_ID, scenarioId: ID(1), steps: [step(0), step(1), step(2)] };
const RESULT: ScenarioResult = {
  id: KEY,
  scenarioId: ID(1),
  points: 6,
  maxPoints: 6,
  percent: 100,
  steps: [fb(0), fb(1), fb(2)],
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

test('FR-11: API calls — URLs, methods, bodies; leaky or malformed answers → server error', async () => {
  const list = fake(200, { scenarios: [summary(1, 'B1')] });
  assert.ok((await loadScenarios(list.fetchImpl)).ok);
  assert.equal(list.calls[0]?.url, '/api/v1/learn/scenarios');
  const one = fake(200, DETAIL);
  assert.ok((await loadScenario(ID(1), one.fetchImpl)).ok);
  assert.equal(one.calls[0]?.url, `/api/v1/learn/scenarios/${ID(1)}`);
  // A grade inside an option is refused, not shown.
  const leaky = {
    ...DETAIL,
    steps: [{ ...step(0), options: [{ id: ID(20), text: 'x', grade: 2 }] }],
  };
  assert.deepEqual(await loadScenario(ID(1), fake(200, leaky).fetchImpl), {
    ok: false,
    error: { kind: 'server' },
  });
  const open = fake(201, RUN);
  const o = await openRun(ID(1), open.fetchImpl);
  assert.ok(o.ok && o.value.runId === RUN_ID);
  assert.equal(open.calls[0]?.url, `/api/v1/learn/scenarios/${ID(1)}/runs`);
  assert.equal(open.calls[0]?.init.method, 'POST');
  const leakyRun = {
    ...RUN,
    steps: [{ ...step(0), options: [{ id: ID(20), text: 'x', grade: 2 }] }],
  };
  assert.deepEqual(await openRun(ID(1), fake(201, leakyRun).fetchImpl), {
    ok: false,
    error: { kind: 'server' },
  });
  const check = fake(200, fb(0));
  const c = await checkStep(ID(1), RUN_ID, ID(10), ID(20), check.fetchImpl);
  assert.ok(c.ok && c.value.grade === 2);
  assert.equal(
    check.calls[0]?.url,
    `/api/v1/learn/scenarios/${ID(1)}/runs/${RUN_ID}/steps/${ID(10)}/check`,
  );
  assert.equal(check.calls[0]?.init.method, 'POST');
  assert.deepEqual(JSON.parse(String(check.calls[0]?.init.body)), { optionId: ID(20) });
  const post = fake(201, RESULT);
  const body = { idemKey: KEY, runId: RUN_ID };
  const r = await sendRun(ID(1), body, post.fetchImpl);
  assert.ok(r.ok && r.value.percent === 100);
  assert.equal(post.calls[0]?.url, `/api/v1/learn/scenarios/${ID(1)}/attempts`);
  assert.deepEqual(JSON.parse(String(post.calls[0]?.init.body)), body);
  const stale = await sendRun(ID(1), body, fake(409, { type: SCENARIO_STALE }).fetchImpl);
  assert.deepEqual(stale, { ok: false, error: { kind: 'conflict', type: SCENARIO_STALE } });
  assert.deepEqual(await loadScenarios(fake(200, { scenarios: 1 }).fetchImpl), {
    ok: false,
    error: { kind: 'server' },
  });
});

test('FR-11: byLevel — A2 → C1 order, empty levels left out, order inside a level kept', () => {
  const list = [summary(3, 'B2'), summary(1, 'B1'), summary(4, 'B2'), summary(2, 'B1')];
  assert.deepEqual(
    byLevel(list).map((g) => [g.level, g.scenarios.map((s) => s.position)]),
    [
      ['B1', [1, 2]],
      ['B2', [3, 4]],
    ],
  );
  assert.deepEqual(byLevel([]), []);
});

test('FR-11: play — record each checked step; the body {idemKey, runId} only when all are checked', () => {
  let play = startPlay(RUN, KEY);
  assert.equal(stepIndex(play), 0);
  assert.equal(submitBody(play), null);
  play = record(play, fb(0));
  play = record(play, fb(1));
  assert.equal(stepIndex(play), 2);
  assert.equal(submitBody(play), null);
  play = record(play, fb(2));
  assert.deepEqual(submitBody(play), { idemKey: KEY, runId: RUN_ID });
});

test('FR-11: property — the body exists exactly when every step is checked, and has no picks', () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 6 }), fc.integer({ min: 0, max: 6 }), (n, done) => {
      const run = { ...RUN, steps: Array.from({ length: n }, (_, i) => step(i)) };
      let play = startPlay(run, KEY);
      for (let i = 0; i < Math.min(done, n); i++) play = record(play, fb(i));
      const out = submitBody(play);
      assert.equal(out !== null, Math.min(done, n) === n);
      if (out) assert.deepEqual(Object.keys(out).sort(), ['idemKey', 'runId']);
    }),
  );
});

test('FR-11: verdict thresholds (BVA 59/60, 84/85) and grade labels', () => {
  const cases: Array<[number, RegExp]> = [
    [0, /أعد المحاولة/],
    [59, /أعد المحاولة/],
    [60, /أداء جيد/],
    [84, /أداء جيد/],
    [85, /ممتاز/],
    [100, /ممتاز/],
  ];
  for (const [p, re] of cases) assert.match(verdict(p), re, String(p));
  assert.deepEqual(
    [GRADE_TEXT[2], GRADE_TEXT[1], GRADE_TEXT[0]],
    ['ممتاز', 'مقبول', 'يحتاج تحسين'],
  );
  assert.deepEqual([GRADE_CLASS[2], GRADE_CLASS[1], GRADE_CLASS[0]], ['p-good', 'p-warn', 'p-bad']);
});

test('FR-11: simError — which failures reload the scenario and which keep the picks', () => {
  const cases: Array<[Parameters<typeof simError>[0], boolean]> = [
    [{ kind: 'conflict', type: SCENARIO_STALE }, true],
    [{ kind: 'conflict', type: SCENARIO_RUN_CLOSED }, true],
    [{ kind: 'conflict', type: 'urn:other' }, true],
    [{ kind: 'notFound' }, true],
    [{ kind: 'invalid' }, true],
    [{ kind: 'network' }, false],
    [{ kind: 'server' }, false],
  ];
  for (const [error, reload] of cases) {
    const out = simError(error);
    assert.equal(out.reload, reload, error.kind);
    assert.ok(out.text.length > 0);
  }
  assert.match(simError({ kind: 'conflict', type: SCENARIO_STALE }).text, /تحديث/);
  assert.match(simError({ kind: 'conflict', type: SCENARIO_RUN_CLOSED }).text, /انتهت/);
});
