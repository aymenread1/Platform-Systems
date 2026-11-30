// T-11 / FR-11 (critical): idempotency, A-08 latest-is-official, worst case, properties,
// concurrency, stress and a republished step (409 stale, the old attempt unchanged).
// Worst case: a 4-step scenario has 3 options per step, one of each grade, so the 3⁴ = 81 pick
// combinations are exactly all grade combinations; each is submitted through the API and checked
// against an exact oracle (points, percent with half-up rounding, per-step grade and feedback),
// and after each the list shows it as the latest attempt.
// fast-check: for any run 0 ≤ percent ≤ 100, and improving one pick never lowers the percent.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { type Grade, SCENARIO_STALE, scenarioListSchema, scenarioResultSchema } from '@beh/shared';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import * as h from './helpers.ts';
import * as p from './placement-helpers.ts';
import * as s from './scenarios-helpers.ts';

const dbs = h.openDbs();
const clock: p.Clock = { now: Date.parse('2026-12-01T08:00:00.000Z') };
let server: FastifyInstance;
let all: s.ScenarioKey[];
let fx: s.ScenarioKey;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  all = await s.scenarioKeys(dbs);
  fx = all[0] as s.ScenarioKey;
  server = await p.buildServer(dbs, clock);
});
beforeEach(async () => {
  await h.reset(dbs);
  await h.seed(dbs);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

async function newTrainee(bank = h.BANK_A): Promise<string> {
  const [id] = await p.addTrainees(dbs, bank, 1);
  return h.insertSession(dbs, { id: String(id), bank }, clock.now);
}

/** Exact oracle of A-08 with half-up rounding: ⌊100p / 2n + ½⌋ via integer remainder. */
function oracle(points: number, steps: number): number {
  const q = Math.floor((100 * points) / (2 * steps));
  return 2 * (100 * points - q * 2 * steps) >= 2 * steps ? q + 1 : q;
}

async function submitGrades(token: string, sc: s.ScenarioKey, grades: Grade[], key = randomUUID()) {
  clock.now += 10;
  const res = await s.submit(server, token, sc.id, s.body(s.run(sc, grades), key));
  return res;
}

async function rowOf(token: string, id = fx.id) {
  const list = scenarioListSchema.parse((await s.get(server, s.URL_LIST, token)).json());
  return list.scenarios.find((x) => x.id === id);
}

test('FR-11: same idemKey twice → 201 then 200 with the same result; one row, one audit', async () => {
  const token = await newTrainee();
  const key = randomUUID();
  const first = await submitGrades(token, fx, [1, 2, 0, 2], key);
  const again = await submitGrades(token, fx, [2, 2, 2, 2], key);
  assert.equal(first.statusCode, 201);
  assert.equal(again.statusCode, 200);
  assert.deepEqual(again.json(), first.json());
  assert.equal(scenarioResultSchema.parse(again.json()).percent, 63);
  // The same key on another scenario is not a replay: 422, nothing stored.
  const reused = await submitGrades(token, all[1] as s.ScenarioKey, [2], key);
  assert.equal(reused.statusCode, 422);
  assert.equal((await s.attemptRows(dbs)).length, 1);
  assert.equal((await s.auditRows(dbs)).length, 1);
});

test('FR-11: A-08 — every attempt kept, the latest is official: 100 then 25 → last 25, best 100', async () => {
  const token = await newTrainee();
  await submitGrades(token, fx, [2, 2, 2, 2]);
  const second = scenarioResultSchema.parse((await submitGrades(token, fx, [1, 1, 0, 0])).json());
  assert.equal(second.percent, 25);
  const row = await rowOf(token);
  assert.deepEqual([row?.attempts, row?.best, row?.last], [2, 100, { percent: 25, at: second.at }]);
  assert.equal((await s.attemptRows(dbs)).length, 2);
});

test('FR-11: worst case 3⁴ = 81 pick combinations of a 4-step scenario against the oracle', async () => {
  const token = await newTrainee();
  const seen = new Set<string>();
  for (let k = 0; k < 81; k++) {
    const grades = [0, 1, 2, 3].map((i) => (Math.floor(k / 3 ** i) % 3) as Grade);
    const res = await submitGrades(token, fx, grades);
    assert.equal(res.statusCode, 201, grades.join(''));
    const r = scenarioResultSchema.parse(res.json());
    const points = grades.reduce<number>((a, g) => a + g, 0);
    assert.deepEqual([r.points, r.maxPoints, r.percent], [points, 8, oracle(points, 4)]);
    assert.deepEqual(
      r.steps.map((x) => [x.grade, x.feedback_ar]),
      fx.steps.map((st, i) => [grades[i], st.feedback.get(st.byGrade[grades[i] as Grade])]),
    );
    const row = await rowOf(token);
    assert.equal(row?.last?.percent, r.percent);
    assert.equal(row?.attempts, k + 1);
    seen.add(
      s
        .run(fx, grades)
        .map((pk) => pk.optionId)
        .join(),
    );
  }
  assert.equal(seen.size, 81);
  const rows = await s.attemptRows(dbs);
  assert.equal(rows.length, 81);
  assert.equal((await rowOf(token))?.best, 100);
});

test('FR-11: property — 0 ≤ percent ≤ 100 and improving one pick never lowers the percent', async () => {
  const token = await newTrainee();
  const grade = fc.constantFrom<Grade>(0, 1, 2);
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 0, max: 3 }),
      fc.tuple(grade, grade, grade, grade),
      fc.integer({ min: 0, max: 3 }),
      async (at, grades, step) => {
        const sc = all[at] as s.ScenarioKey;
        const base = scenarioResultSchema.parse((await submitGrades(token, sc, grades)).json());
        assert.ok(base.percent >= 0 && base.percent <= 100);
        if (grades[step] === 2) return;
        const better = grades.map((g, i) => (i === step ? ((g + 1) as Grade) : g));
        const up = scenarioResultSchema.parse((await submitGrades(token, sc, better)).json());
        assert.ok(up.percent >= base.percent, `${grades} → ${better}`);
        assert.equal(up.points, base.points + 1);
      },
    ),
    { numRuns: 30 },
  );
});

test('FR-11: concurrency — 10 parallel submissions with one idemKey → exactly one row', async () => {
  const token = await newTrainee();
  const key = randomUUID();
  const res = await Promise.all(
    Array.from({ length: 10 }, () =>
      s.submit(server, token, fx.id, s.body(s.run(fx, [2, 1]), key)),
    ),
  );
  assert.deepEqual(
    res.map((r) => r.statusCode).sort(),
    [200, 200, 200, 200, 200, 200, 200, 200, 200, 201],
  );
  assert.equal(new Set(res.map((r) => r.json().id)).size, 1);
  assert.equal((await s.attemptRows(dbs)).length, 1);
  assert.equal((await s.auditRows(dbs)).length, 1);
});

test('FR-11: stress — 200 concurrent submissions of 100 trainees in two banks', async () => {
  const a = await p.addTrainees(dbs, h.BANK_A, 50);
  const b = await p.addTrainees(dbs, h.BANK_B, 50);
  const users = [...a.map((id) => [id, h.BANK_A]), ...b.map((id) => [id, h.BANK_B])];
  const tokens = await Promise.all(
    users.map(([id, bank]) =>
      h.insertSession(dbs, { id: String(id), bank: String(bank) }, clock.now),
    ),
  );
  const started = performance.now();
  const res = await Promise.all(
    [...tokens, ...tokens].map((t, i) => {
      const sc = all[i % 4] as s.ScenarioKey;
      return s.submit(server, t, sc.id, s.body(s.run(sc, [(i % 3) as Grade])));
    }),
  );
  const ms = performance.now() - started;
  assert.ok(res.every((r) => r.statusCode === 201));
  assert.ok(res.every((r, i) => r.json().percent === [0, 50, 100][i % 3]));
  const rows = await s.attemptRows(dbs);
  assert.equal(rows.length, 200);
  const bankOf = new Map(users.map(([id, bank]) => [String(id), String(bank)]));
  assert.ok(rows.every((r) => bankOf.get(String(r.user_id)) === r.tenant_id));
  assert.equal((await s.auditRows(dbs)).length, 200);
  assert.ok(ms < 30_000, `200 submissions took ${Math.round(ms)} ms`);
});

test('FR-11: a republished step → 409 stale on check and submit; old attempt replays unchanged', async () => {
  const token = await newTrainee();
  const key = randomUUID();
  const first = await submitGrades(token, fx, [2, 2, 2, 2], key);
  assert.equal(first.statusCode, 201);
  const st = fx.steps[3] as s.StepKey;
  const [cur] = await dbs.owner`select body from content_versions
                                where item_id = ${st.id} and status = 'published'`;
  const options = cur?.body.options.map((o: { grade: number }) => ({ ...o, grade: 2 - o.grade }));
  try {
    await dbs.owner`update content_versions set status = 'archived'
                    where item_id = ${st.id} and version = ${st.version}`;
    await dbs.owner`insert into content_versions (item_id, version, status, body)
                    values (${st.id}, ${st.version + 1}, 'published',
                            ${dbs.owner.json({ ...cur?.body, options })})`;
    const stale = await submitGrades(token, fx, [2, 2, 2, 2]);
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().type, SCENARIO_STALE);
    const check = await s.post(server, token, s.urlCheck(fx.id, st.id), {
      version: st.version,
      optionId: st.byGrade[2],
    });
    assert.equal(check.statusCode, 409);
    const fresh = (await s.scenarioKeys(dbs))[0] as s.ScenarioKey;
    const res = scenarioResultSchema.parse((await submitGrades(token, fresh, [2, 2, 2, 2])).json());
    assert.equal(res.percent, 100);
    // The replay of the first key still shows the grades and feedback it was graded with.
    const replay = await submitGrades(token, fx, [0], key);
    assert.equal(replay.statusCode, 200);
    assert.deepEqual(replay.json(), first.json());
    const old = (await s.attemptRows(dbs)).find((r) => r.id === first.json().id);
    assert.equal(old?.picks[3].version, st.version);
  } finally {
    await dbs.owner.begin(async (tx) => {
      await tx`alter table content_versions disable trigger content_versions_guard`;
      await tx`delete from content_versions where item_id = ${st.id} and version > ${st.version}`;
      await tx`update content_versions set status = 'published' where item_id = ${st.id}`;
      await tx`alter table content_versions enable trigger content_versions_guard`;
    });
  }
});
