// T-19 / T-20 (FR-18, FR-19, A-03, A-09) critical: the final assessment through the API — the
// 6/7 units boundary, the draw as stored (ids, versions, order; no answers sent), one open attempt,
// the 40:00 + 60 s / + 61 s submission boundary, idempotent submission, invalid sheets, results
// without per-question answers, 68% vs 70% (the adjacent achievable scores of the 50-weight bank)
// and the automatic certificate, audit rows, and the reports' «after» level now real.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import {
  FINAL_EXPIRED,
  FINAL_NOT_ELIGIBLE,
  finalResultSchema,
  finalViewSchema,
  LEVELS,
} from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import * as f from './final-helpers.ts';
import * as h from './helpers.ts';
import * as p from './placement-helpers.ts';

const dbs = h.openDbs();
const clock: p.Clock = { now: Date.parse('2026-12-01T08:00:00.000Z') };
let server: FastifyInstance;
let api: f.Api;
let key: Map<string, f.KeyRow>;
let ids: Record<h.UserKey, string>;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  key = await f.answerKey(dbs);
  server = await p.buildServer(dbs, clock);
  api = { server, dbs, clock };
});
beforeEach(async () => {
  clock.now = Date.parse('2026-12-01T08:00:00.000Z');
  await h.reset(dbs);
  ids = await h.seed(dbs);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

test('FR-18: 6 completed units → 409 with the reason; 7 → 201 and an attempt', async () => {
  const six = await f.trainee(dbs, h.BANK_A, 6);
  const refused = await f.start(api, six);
  assert.equal(refused.res.statusCode, 409);
  assert.equal(refused.res.json().type, FINAL_NOT_ELIGIBLE);
  const view = finalViewSchema.parse((await f.call(api, six, 'GET', f.URL_VIEW)).json());
  assert.deepEqual([view.completedUnits, view.blocked, view.open], [6, 'units', null]);
  await f.completeUnits(dbs, six, 7);
  const ok = await f.start(api, six);
  assert.equal(ok.res.statusCode, 201);
  assert.equal((await f.attemptRows(dbs)).length, 1);
});

test('FR-18/A-03: 20 questions, 5 per level, stored with versions in the order sent; no answers sent', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  const { res, attempt } = await f.start(api, t);
  assert.ok(attempt);
  assert.equal(attempt.questions.length, 20);
  for (const level of LEVELS) {
    assert.equal(attempt.questions.filter((q) => key.get(q.id)?.level === level).length, 5, level);
  }
  assert.equal(Date.parse(attempt.deadlineAt) - Date.parse(attempt.startedAt), 40 * f.MIN);
  assert.ok(!/"(correct|weight|level|grade)"/.test(res.body), 'no answer, weight or level field');
  const [row] = await f.attemptRows(dbs);
  assert.deepEqual(
    row?.question_ids,
    attempt.questions.map((q) => q.id),
  );
  assert.deepEqual(
    row?.question_versions,
    attempt.questions.map(() => 1),
  );
  assert.equal(row?.submitted_at, null);
  const audit = await f.auditRows(dbs, 'final.start');
  assert.deepEqual(
    audit.map((a) => a.target),
    [`final_attempt:${attempt.id}`],
  );
});

test('FR-18: start while an attempt is open returns the same attempt (200), nothing new stored', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  const first = await f.start(api, t);
  clock.now += 10 * f.MIN;
  const again = await f.start(api, t);
  assert.equal(again.res.statusCode, 200);
  assert.equal(again.attempt?.id, first.attempt?.id);
  assert.deepEqual(again.attempt?.questions, first.attempt?.questions);
  assert.equal((await f.attemptRows(dbs)).length, 1);
  const view = finalViewSchema.parse((await f.call(api, t, 'GET', f.URL_VIEW)).json());
  assert.equal(view.open?.id, first.attempt?.id);
  assert.equal(view.open?.now, new Date(clock.now).toISOString());
});

test('FR-18: submission at 40:00 + 60 s is graded; at + 61 s it is refused (409) and stays unscored', async () => {
  for (const [late, status] of [
    [60_000, 201],
    [61_000, 409],
  ] as const) {
    clock.now = Date.parse('2026-12-01T08:00:00.000Z');
    const t = await f.trainee(dbs, h.BANK_A, 7);
    const { attempt } = await f.start(api, t);
    assert.ok(attempt);
    clock.now += 40 * f.MIN + late;
    const res = await f.submit(api, t, attempt.id, f.sheetFor(attempt, key, 50));
    assert.equal(res.statusCode, status, `+${late} ms`);
    if (status === 409) assert.equal(res.json().type, FINAL_EXPIRED);
  }
  const rows = await f.attemptRows(dbs);
  // both started at the same instant: compare without order
  assert.deepEqual(rows.map((r) => [r.score, r.level]).sort(), [
    [null, null],
    [100, 'C1'],
  ]);
});

test('FR-18: the result has score and level only — never which answers were right', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  const { sub } = await f.takeFinal(api, t, key, 34);
  assert.equal(sub.statusCode, 201);
  const body = sub.json();
  assert.deepEqual(Object.keys(body).sort(), [
    'certificate',
    'id',
    'level',
    'passed',
    'score',
    'submittedAt',
  ]);
  assert.deepEqual(
    [body.score, body.level, body.passed, body.certificate],
    [68, 'B2', false, null],
  );
  const view = finalViewSchema.parse((await f.call(api, t, 'GET', f.URL_VIEW)).json());
  assert.ok(!/"(correct|answers|answerIndex)"/.test(JSON.stringify(view)));
  assert.equal(view.last?.score, 68);
});

test('FR-18: submitting again is idempotent — 200 with the stored result, whatever the new body', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  const { attempt, sub } = await f.takeFinal(api, t, key, 20);
  const again = await f.submit(api, t, attempt.id, f.sheetFor(attempt, key, 50));
  assert.equal(again.statusCode, 200);
  assert.deepEqual(again.json(), sub.json());
  clock.now += 2 * 60 * f.MIN;
  const late = await f.submit(api, t, attempt.id, { answers: [] });
  assert.equal(late.statusCode, 200, 'a replay after the deadline is still the stored result');
  assert.equal((await f.auditRows(dbs, 'final.submit')).length, 1);
});

test('FR-18: invalid sheets → 422 and nothing stored (unknown, duplicate, out of range, malformed)', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  const { attempt } = await f.start(api, t);
  assert.ok(attempt);
  const q = attempt.questions[0] as { id: string; options: string[] };
  for (const body of [
    { answers: [{ questionId: crypto.randomUUID(), answerIndex: 0 }] },
    {
      answers: [
        { questionId: q.id, answerIndex: 0 },
        { questionId: q.id, answerIndex: 1 },
      ],
    },
    { answers: [{ questionId: q.id, answerIndex: q.options.length }] },
    { answers: [{ questionId: q.id, answerIndex: -1 }] },
    { answers: [{ questionId: q.id, answerIndex: 0, correct: 0 }] },
    { answers: Array.from({ length: 21 }, () => ({ questionId: q.id, answerIndex: 0 })) },
    { answers: 'x' },
    {},
  ]) {
    const res = await f.submit(api, t, attempt.id, body);
    assert.equal(res.statusCode, 422, JSON.stringify(body).slice(0, 80));
  }
  const [row] = await f.attemptRows(dbs);
  assert.equal(row?.submitted_at, null);
  const empty = await f.submit(api, t, attempt.id, { answers: [] });
  assert.equal(empty.statusCode, 201, 'nothing answered is a valid (zero) sheet');
  assert.deepEqual([empty.json().score, empty.json().level], [0, 'A2']);
});

test('FR-19: 70% with 7 units issues the certificate in the same submission; 68% does not', async () => {
  const fail = await f.trainee(dbs, h.BANK_A, 7);
  const low = await f.takeFinal(api, fail, key, 34);
  assert.equal(low.sub.json().certificate, null);
  const pass = await f.trainee(dbs, h.BANK_A, 7);
  const high = await f.takeFinal(api, pass, key, 35);
  const result = finalResultSchema.parse(high.sub.json());
  assert.deepEqual([result.score, result.passed, result.level], [70, true, 'B2']);
  assert.match(result.certificate ?? '', /^IC-BE-2026-[0-9]{6}$/);
  const certs = await f.certRows(dbs);
  assert.equal(certs.length, 1);
  assert.deepEqual(
    [certs[0]?.user_id, certs[0]?.serial, certs[0]?.level, certs[0]?.attempt_id],
    [pass.id, result.certificate, 'B2', high.attempt.id],
  );
  assert.equal(certs[0]?.holder_name, 'متدرب', 'name snapshot');
  assert.equal(certs[0]?.verify_token_hash.length, 32);
  const issued = await f.auditRows(dbs, 'certificate.issue');
  assert.deepEqual(
    issued.map((a) => [a.actor_id, a.target, a.meta.serial]),
    [[pass.id, `certificate:${certs[0]?.id}`, result.certificate]],
  );
  const submitted = await f.auditRows(dbs, 'final.submit');
  assert.deepEqual(
    submitted.map((a) => a.meta),
    [
      { score: 68, level: 'B2', passed: false },
      { score: 70, level: 'B2', passed: true },
    ],
  );
});

test('FR-19: a pass without 7 completed units at submission (a unit unpublished meanwhile) issues nothing', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  const { attempt } = await f.start(api, t);
  assert.ok(attempt);
  // the owner drops one completion (as if the unit no longer counted): 6 remain
  await h.unrestricted(
    dbs,
    ['unit_completions'],
    (tx) => tx`delete from unit_completions where user_id = ${t.id} and unit_id =
                 (select unit_id from unit_completions where user_id = ${t.id} limit 1)`,
  );
  const res = await f.submit(api, t, attempt.id, f.sheetFor(attempt, key, 50));
  assert.deepEqual([res.json().passed, res.json().certificate], [true, null]);
  assert.equal((await f.certRows(dbs)).length, 0);
});

test("FR-16 (A-09): the reports' «after» level is the submitted final level (latest in the period)", async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  await f.takeFinal(api, t, key, 30);
  const admin = { id: ids.admin, bank: h.BANK_A };
  const res = await f.call(api, admin, 'GET', '/api/v1/reports/trainees?sort=after');
  assert.equal(res.statusCode, 200);
  const row = res.json().items.find((r: { id: string }) => r.id === t.id);
  assert.equal(row?.after, 'B2', '60% → B2');
  const summary = (await f.call(api, admin, 'GET', '/api/v1/reports/summary')).json();
  assert.equal(summary.levels.after.B2, 1);
});
