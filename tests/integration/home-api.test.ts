// T-12 / FR-14 (medium): GET /api/v1/learn/home.
// Techniques: decision table of the next step (placement none/done × units none/some/all, through
// the API with real placement and quiz submissions); robust BVA on the completion percentage
// (0, 1, 9, 10 of 10 units); pairwise placement (none, A2 first, C1 first then retaken) ×
// completed units (0, 1, 10) × day (2) in 9 rows with every pair covered (asserted); the phrase of
// the day (same day → same phrase for every trainee and bank, next Riyadh day → the next one);
// the level is the first attempt; roles (403/401); cross-bank (home shows only the session
// user's own data) and the correct answers never appear.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { type Home, homeSchema, phraseOfDayIndex } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import * as h from './helpers.ts';
import * as ph from './phrases-helpers.ts';
import * as p from './placement-helpers.ts';
import * as u from './units-helpers.ts';

const dbs = h.openDbs();
const BASE = Date.parse('2026-12-01T08:00:00.000Z');
const clock: p.Clock = { now: BASE };
let ids: Record<h.UserKey, string>;
let server: FastifyInstance;
let key: p.KeyRow[];
let units: u.UnitKey[];
let seeded: ph.SeedPhrase[];

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  key = await p.answerKey(dbs);
  units = await u.unitKeys(dbs);
  seeded = await ph.seededPhrases(dbs);
  server = await p.buildServer(dbs, clock);
});
beforeEach(async () => {
  clock.now = BASE;
  await h.reset(dbs);
  ids = await h.seed(dbs);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const session = (k: h.UserKey = 'trainee') =>
  h.insertSession(dbs, { id: ids[k], bank: h.USERS[k].bank }, clock.now);

interface Trainee {
  id: string;
  bank: string;
}
const tokenOf = (t: Trainee) => h.insertSession(dbs, t, clock.now);

async function newTrainee(bank = h.BANK_A): Promise<Trainee> {
  const [id] = await p.addTrainees(dbs, bank, 1);
  return { id: String(id), bank };
}

/** A placement attempt through the API: every answer right (C1) or every answer wrong (A2). */
async function place(t: Trainee, allRight: boolean): Promise<void> {
  const answers = p.sheet(key, () => allRight);
  const res = await p.submit(server, await tokenOf(t), { idemKey: randomUUID(), answers });
  assert.equal(res.statusCode, 201, res.body);
}

/** Completes the first `n` units through the API (a full-mark quiz each). */
async function complete(t: Trainee, n: number): Promise<void> {
  const token = await tokenOf(t);
  for (const unit of units.slice(0, n)) {
    const res = await u.submit(
      server,
      token,
      unit.id,
      u.body(u.sheet(unit, unit.questions.length)),
    );
    assert.equal(res.statusCode, 201, res.body);
  }
}

async function homeOf(t: Trainee): Promise<Home> {
  const res = await ph.home(server, await tokenOf(t));
  assert.equal(res.statusCode, 200, res.body);
  return homeSchema.parse(res.json());
}

const podAt = (ms: number) => {
  const i = phraseOfDayIndex(new Date(ms), seeded.length) as number;
  return seeded[i] as ph.SeedPhrase;
};

test('FR-14: a new trainee — no level, 0 of 10 units, next step «تحديد المستوى», a phrase of the day', async () => {
  const out = await homeOf({ id: ids.trainee, bank: h.BANK_A });
  assert.equal(out.level, null);
  assert.deepEqual(out.completion, { done: 0, total: 10, percent: 0 });
  assert.deepEqual(out.next, { kind: 'placement' });
  assert.deepEqual(out.phraseOfDay, podAt(clock.now));
});

test('FR-14: decision table — placement none/done × units none/some/all through the API', async () => {
  const first = units[0] as u.UnitKey;
  const rows: Array<[string, boolean, number, (home: Home) => void]> = [
    ['no placement, no units', false, 0, (x) => assert.deepEqual(x.next, { kind: 'placement' })],
    ['no placement, 3 units', false, 3, (x) => assert.deepEqual(x.next, { kind: 'placement' })],
    ['no placement, all units', false, 10, (x) => assert.deepEqual(x.next, { kind: 'placement' })],
    [
      'placement, no units',
      true,
      0,
      (x) =>
        assert.deepEqual(
          [x.next.kind, x.next.kind === 'unit' && x.next.unitId],
          ['unit', first.id],
        ),
    ],
    [
      'placement, 3 units',
      true,
      3,
      (x) =>
        assert.deepEqual(
          [x.next.kind, x.next.kind === 'unit' && x.next.unitId],
          ['unit', units[3]?.id],
        ),
    ],
    ['placement, all units', true, 10, (x) => assert.deepEqual(x.next, { kind: 'simulator' })],
  ];
  for (const [name, placed, done, check] of rows) {
    const t = await newTrainee();
    if (placed) await place(t, false);
    await complete(t, done);
    const out = await homeOf(t);
    check(out);
    assert.equal(out.completion.done, done, name);
    assert.equal(out.level !== null, placed, name);
  }
});

test('FR-14: the next unit carries its titles and position', async () => {
  const t = await newTrainee();
  await place(t, true);
  await complete(t, 2);
  const out = await homeOf(t);
  assert.equal(out.next.kind, 'unit');
  if (out.next.kind !== 'unit') return;
  assert.equal(out.next.position, 3);
  assert.equal(out.next.unitId, units[2]?.id);
  assert.ok(out.next.title_en.length > 0 && out.next.title_ar.length > 0);
});

test('FR-14: robust BVA — completion 0, 1, 9, 10 of 10 units → 0, 10, 90, 100 %', async () => {
  for (const [done, percent] of [
    [0, 0],
    [1, 10],
    [9, 90],
    [10, 100],
  ] as const) {
    const t = await newTrainee();
    await complete(t, done);
    assert.deepEqual((await homeOf(t)).completion, { done, total: 10, percent }, `${done}/10`);
  }
});

test('FR-14: completions of a unit that is no longer published do not count', async () => {
  const t = await newTrainee();
  await complete(t, 2);
  const gone = units[0] as u.UnitKey;
  try {
    await dbs.owner`update content_versions set status = 'archived'
                    where item_id = ${gone.id} and version = ${gone.version}`;
    assert.deepEqual((await homeOf(t)).completion, { done: 1, total: 9, percent: 11 });
  } finally {
    // A published version cannot be re-published by the guard, so lift it for the undo only.
    await dbs.owner.begin(async (tx) => {
      await tx`alter table content_versions disable trigger content_versions_guard`;
      await tx`update content_versions set status = 'published'
               where item_id = ${gone.id} and version = ${gone.version}`;
      await tx`alter table content_versions enable trigger content_versions_guard`;
    });
  }
  assert.equal((await homeOf(t)).completion.done, 2);
});

/** 9 rows over placement (3) × units (3) × day (2): d = (p + u) mod 2 covers every pair. */
const PAIRWISE = [0, 1, 2].flatMap((pl) => [0, 1, 2].map((un) => [pl, un, (pl + un) % 2] as const));

test('FR-14: pairwise — the table covers every pair of values (asserted)', () => {
  for (const [a, b] of [
    [0, 1],
    [0, 2],
    [1, 2],
  ] as const) {
    const sizes = [3, 3, 2];
    const [va, vb] = [sizes[a] as number, sizes[b] as number];
    const seen = new Set(PAIRWISE.map((r) => `${r[a]}-${r[b]}`));
    assert.equal(seen.size, va * vb, `factors ${a},${b}`);
  }
});

test('FR-14: pairwise — placement {none, A2 first, C1 first then retaken as A2} × units {0, 1, 10} × day {0, 1}', async () => {
  const UNITS_DONE = [0, 1, 10];
  for (const [placement, unitIdx, day] of PAIRWISE) {
    clock.now = BASE;
    const t = await newTrainee();
    if (placement === 1) await place(t, false);
    if (placement === 2) {
      await place(t, true);
      clock.now += 31 * p.DAY;
      await place(t, false);
      clock.now = BASE;
    }
    await complete(t, UNITS_DONE[unitIdx] as number);
    clock.now = BASE + day * p.DAY;
    const out = await homeOf(t);
    const row = `placement ${placement}, units ${unitIdx}, day ${day}`;
    const level = [null, { level: 'A2', score: 0 }, { level: 'C1', score: 100 }][placement];
    assert.deepEqual(out.level, level, row);
    const done = UNITS_DONE[unitIdx] as number;
    assert.equal(out.completion.done, done, row);
    const expectedNext = placement === 0 ? 'placement' : done === 10 ? 'simulator' : 'unit';
    assert.equal(out.next.kind, expectedNext, row);
    assert.deepEqual(out.phraseOfDay, podAt(clock.now), row);
  }
});

test('FR-14: the phrase of the day — same for everyone on a day, the next one at midnight in Riyadh', async () => {
  const a = await homeOf({ id: ids.trainee, bank: h.BANK_A });
  const b = await homeOf({ id: ids.traineeB, bank: h.BANK_B });
  assert.deepEqual(a.phraseOfDay, b.phraseOfDay);
  assert.deepEqual(a.phraseOfDay, podAt(BASE));
  clock.now = Date.parse('2026-12-01T20:59:59.000Z'); // 23:59:59 in Riyadh
  assert.deepEqual((await homeOf({ id: ids.trainee, bank: h.BANK_A })).phraseOfDay, a.phraseOfDay);
  clock.now = Date.parse('2026-12-01T21:00:00.000Z'); // 00:00:00 the next day
  const next = (await homeOf({ id: ids.trainee, bank: h.BANK_A })).phraseOfDay;
  const i = seeded.findIndex((s) => s.id === a.phraseOfDay?.id);
  assert.deepEqual(next, seeded[(i + 1) % seeded.length]);
  assert.notDeepEqual(next, a.phraseOfDay);
});

test('FR-14: the level is the first placement attempt, even after a better or worse retake', async () => {
  const t = await newTrainee();
  await place(t, false);
  clock.now += 31 * p.DAY;
  await place(t, true);
  assert.deepEqual((await homeOf(t)).level, { level: 'A2', score: 0 });
});

test('FR-14: roles — trainee 200; manager, bank admin, platform admin 403; no session 401', async () => {
  for (const [who, status] of [
    ['trainee', 200],
    ['manager', 403],
    ['admin', 403],
    ['platform', 403],
  ] as const) {
    assert.equal((await ph.home(server, await session(who))).statusCode, status, who);
  }
  assert.equal((await ph.home(server)).statusCode, 401);
  assert.equal((await ph.home(server, 'not-a-session')).statusCode, 401);
});

test("FR-14: cross-bank — home shows only the signed-in trainee's own progress", async () => {
  const a = await newTrainee(h.BANK_A);
  await place(a, true);
  await complete(a, 4);
  const b = await newTrainee(h.BANK_B);
  const bHome = await homeOf(b);
  assert.equal(bHome.level, null);
  assert.deepEqual(bHome.completion, { done: 0, total: 10, percent: 0 });
  assert.deepEqual(bHome.next, { kind: 'placement' });
  // A colleague of the same bank has none of a's progress either.
  const a2 = await homeOf(await newTrainee(h.BANK_A));
  assert.deepEqual(a2.completion, { done: 0, total: 10, percent: 0 });
  assert.equal(a2.level, null);
  assert.equal((await homeOf(a)).completion.done, 4);
  // Nothing of the other bank appears in a response body, and no answers are exposed.
  const body = (await ph.home(server, await tokenOf(b))).body;
  for (const secret of [h.BANK_A, a.id, 'correct', 'weight', 'grade']) {
    assert.ok(!body.includes(secret), `leaked ${secret}`);
  }
});
