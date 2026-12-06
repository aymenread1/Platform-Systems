// T-23 / FR-21 (critical) acceptance: «تعديل سؤال لا يغيّر درجات تاريخية». For each graded path —
// placement, unit quiz, scenario, final — a trainee's stored attempt, then the platform admin
// edits the very question (a new correct answer / grade) and publishes: the stored score and the
// replay of the attempt (same idempotency key) are unchanged, while new attempts use the new
// version. Then a fast-check property: for any sequence of save / publish / delete / archive on a
// question, at most one published and one draft version exist and the old attempt's replay is
// identical.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { parseContentBody, QUIZ_STALE } from '@beh/shared';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import { question } from '../unit/content-fixtures.ts';
import * as a from './admin-helpers.ts';
import * as c from './content-helpers.ts';
import * as f from './final-helpers.ts';
import * as h from './helpers.ts';
import * as p from './placement-helpers.ts';
import * as sc from './scenarios-helpers.ts';
import * as u from './units-helpers.ts';

const dbs = h.openDbs();
const clock = { now: a.CLOCK };
let server: FastifyInstance;
let ed: c.Editor;
let trainee: string;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  server = await p.buildServer(dbs, clock);
});
beforeEach(async () => {
  await h.reset(dbs);
  await c.restoreContent(dbs);
  const ids = await h.seed(dbs);
  ed = c.editor(server, await a.seeded(dbs, ids, 'platform'));
  trainee = await a.seeded(dbs, ids, 'trainee');
});
after(async () => {
  await h.reset(dbs);
  await c.restoreContent(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

/** Saves `over` on the published item as draft n+1 and publishes it. */
async function republish(kind: 'quiz_q' | 'placement_q' | 'final_q', id: string, over: object) {
  const cur = await ed.get(kind, id);
  const d = await ed.save(kind, id, { ...cur.body, ...over });
  return ed.publish(id, d.version);
}

test('FR-21: placement — edit + publish leaves the stored score and its replay; new attempts use v2', async () => {
  const key = await p.answerKey(dbs);
  const k0 = key[0] as p.KeyRow;
  const sheet = { idemKey: randomUUID(), answers: p.sheet(key, () => true) };
  const first = await p.submit(server, trainee, sheet);
  assert.equal(first.statusCode, 201);
  const stored = await p.attemptRows(dbs);
  await republish('placement_q', k0.id, { correct: (k0.correct + 1) % k0.options, text: 'New?' });
  const replay = await p.submit(server, trainee, sheet);
  const pick = (r: { id: string; score: number; level: string; at: string }) =>
    [r.id, r.score, r.level, r.at] as const;
  assert.deepEqual([replay.statusCode, pick(replay.json())], [200, pick(first.json())]);
  assert.deepEqual(await p.attemptRows(dbs), stored);
  const view = (await p.view(server, trainee)).json();
  assert.deepEqual([view.questions[0].version, view.questions[0].text], [2, 'New?']);
  const [other] = await p.addTrainees(dbs, h.BANK_A, 1);
  const tok = await a.sessionFor(dbs, other as string, h.BANK_A);
  const stale = await p.submit(server, tok, { idemKey: randomUUID(), answers: sheet.answers });
  assert.equal(stale.statusCode, 409, 'a sheet on version 1 is refused');
  const fresh = await p.submit(server, tok, {
    idemKey: randomUUID(),
    answers: p.sheet(await p.answerKey(dbs), () => true),
  });
  assert.deepEqual([fresh.statusCode, fresh.json().score], [201, 100]);
});

test('FR-21: unit quiz — the old attempt keeps its corrections; the new one is graded on v2', async () => {
  const [unit] = await u.unitKeys(dbs);
  const uk = unit as u.UnitKey;
  const q0 = uk.questions[0] as u.QuizKey;
  const body = u.body(u.sheet(uk, uk.questions.length));
  const first = await u.submit(server, trainee, uk.id, body);
  assert.equal(first.statusCode, 201);
  const newCorrect = (q0.correct + 1) % q0.options;
  await republish('quiz_q', q0.id, { correct: newCorrect });
  const replay = await u.submit(server, trainee, uk.id, body);
  assert.deepEqual([replay.statusCode, replay.json()], [200, first.json()]);
  const stale = await u.submit(server, trainee, uk.id, u.body(body.answers));
  assert.deepEqual([stale.statusCode, stale.json().type], [409, QUIZ_STALE]);
  const [now] = await u.unitKeys(dbs);
  const next = await u.submit(server, trainee, uk.id, u.body(u.sheet(now as u.UnitKey, 99)));
  assert.equal(next.json().corrections[0].rightIndex, newCorrect);
  assert.equal(next.json().right, uk.questions.length);
});

test('FR-21: scenario — a run keeps its frozen step versions, points and feedback after a re-grade', async () => {
  const [s] = await sc.scenarioKeys(dbs);
  const key = s as sc.ScenarioKey;
  const idem = randomUUID();
  const runId = await sc.play(server, trainee, key, [2]);
  const first = await sc.submit(server, trainee, key.id, sc.body(runId, idem));
  assert.equal(first.statusCode, 201);
  const st = key.steps[0] as sc.StepKey;
  const cur = await ed.get('step', st.id);
  const regraded = parseContentBody('step', cur.body).options.map((o) => ({
    ...o,
    grade: o.id === st.byGrade[2] ? 0 : o.id === st.byGrade[0] ? 2 : o.grade,
  }));
  const d = await ed.save('step', st.id, { ...cur.body, options: regraded });
  await ed.publish(st.id, d.version);
  const replay = await sc.submit(server, trainee, key.id, sc.body(runId, idem));
  assert.deepEqual([replay.statusCode, replay.json()], [200, first.json()]);
  const run = await sc.post(server, trainee, sc.urlRuns(key.id), {});
  assert.equal(run.json().steps[0].version, 2, 'a new run is bound to version 2');
});

test('FR-21: final — the submitted score and level survive an edit of a drawn question', async () => {
  const api = { server, dbs, clock };
  const user = await f.trainee(dbs, h.BANK_A, 7);
  const key = await f.answerKey(dbs);
  const { attempt, sub } = await f.takeFinal(api, user, key, 40);
  assert.equal(sub.statusCode, 201);
  const drawn = attempt.questions[0]?.id as string;
  const k = key.get(drawn) as f.KeyRow;
  await republish('final_q', drawn, { correct: (k.correct + 1) % k.options, weight: 1 });
  const replay = await f.submit(api, user, attempt.id, f.sheetFor(attempt, key, 40));
  assert.deepEqual([replay.statusCode, replay.json()], [200, sub.json()]);
  const view = (await f.call(api, user, 'GET', f.URL_VIEW)).json();
  assert.deepEqual([view.last.score, view.last.level], [sub.json().score, sub.json().level]);
});

type Op = { op: 'save'; correct: number } | { op: 'publish' | 'delete' | 'archive' };
const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ op: fc.constant('save' as const), correct: fc.integer({ min: 0, max: 2 }) }),
  fc.record({ op: fc.constantFrom('publish' as const, 'delete' as const, 'archive' as const) }),
);

test('FR-21: property — any edit/publish sequence keeps ≤ 1 published version and old scores', async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 8 }), async (ops) => {
      const { unit, questions } = await c.liveUnit(ed, 1);
      const q = questions[0] as (typeof questions)[0];
      const answers = [{ questionId: q.id, version: 1, answerIndex: 1 }];
      const body = u.body(answers);
      const first = await u.submit(server, trainee, unit.id, body);
      assert.equal(first.statusCode, 201);
      for (const o of ops) {
        const latest = (await ed.get('quiz_q', q.id)).versions[0]?.version as number;
        const url = c.urlItem('quiz_q', q.id);
        if (o.op === 'save') await ed.call('PUT', url, { body: question({ correct: o.correct }) });
        if (o.op === 'publish') await ed.call('POST', c.PUBLISH, { id: q.id, version: latest });
        if (o.op === 'delete') await ed.call('DELETE', url);
        if (o.op === 'archive') await ed.call('POST', `${url}/archive`);
        const v = await c.storedVersions(dbs, q.id);
        assert.ok(v.filter((x) => x.status === 'published').length <= 1);
        assert.ok(v.filter((x) => x.status === 'draft').length <= 1);
        assert.deepEqual(v[0]?.body, question(), 'version 1 never changes once published');
      }
      const replay = await u.submit(server, trainee, unit.id, body);
      assert.deepEqual([replay.statusCode, replay.json()], [200, first.json()]);
    }),
    { numRuns: 20 },
  );
});
