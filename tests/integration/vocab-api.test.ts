// T-10 / FR-10 (medium): vocabulary boxes kept on the server.
// Techniques: equivalence classes of the responses; robust BVA on the box (−1 and 4 impossible:
// refused by the API schema and by the table's CHECK; 0, 1, 2, 3 reached through the API, 3 +
// known stays 3, 0 + unknown stays 0); decision table box (0–3) × answer (2) = 8 rules; pairwise
// box (4) × answer (2) × device (2) × term (first, middle, last) in 12 rows with every pair
// covered (asserted); invalid bodies → 422; malformed, unknown, draft and non-term ids → one 404;
// role matrix (401/403); cross-bank isolation (API and RLS); two devices see the same boxes;
// concurrent ratings never lose an update; fast-check: for any sequence of answers the box stays
// in [0, 3] and equals the model; the next card prefers the lowest box.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { vocabRateResultSchema, vocabViewSchema } from '@beh/shared';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as h from './helpers.ts';
import * as p from './placement-helpers.ts';
import * as v from './vocab-helpers.ts';

const dbs = h.openDbs();
const clock: p.Clock = { now: Date.parse('2026-12-01T08:00:00.000Z') };
let ids: Record<h.UserKey, string>;
let server: FastifyInstance;
let terms: string[];

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  terms = await v.termIds(dbs);
  server = await p.buildServer(dbs, clock);
});
beforeEach(async () => {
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

async function newTrainee(bank = h.BANK_A): Promise<string> {
  const [id] = await p.addTrainees(dbs, bank, 1);
  return h.insertSession(dbs, { id: String(id), bank }, clock.now);
}

/** Rates `termId` and returns the new box (each rating 10 ms after the previous one). */
async function rateBox(token: string, termId: string, known: boolean): Promise<number> {
  clock.now += 10;
  const res = await v.rate(server, token, termId, { known });
  assert.equal(res.statusCode, 200, res.body);
  return vocabRateResultSchema.parse(res.json()).box;
}

async function boxesOf(token: string): Promise<Map<string, number>> {
  const view = vocabViewSchema.parse((await v.view(server, token)).json());
  return new Map(view.cards.map((c) => [c.id, c.box]));
}

test('FR-10: GET — 30 published terms in order, every box 0, next card the first term', async () => {
  const res = await v.view(server, await session());
  assert.equal(res.statusCode, 200);
  const view = vocabViewSchema.parse(res.json());
  assert.equal(view.cards.length, 30);
  assert.deepEqual(
    view.cards.map((c) => c.id),
    terms,
  );
  assert.equal(view.cards[0]?.term, 'account holder');
  assert.equal(view.cards[0]?.ar, 'صاحب الحساب');
  assert.ok(view.cards.every((c) => c.box === 0 && c.definition.length > 0));
  assert.equal(view.next, terms[0]);
});

test('FR-10: robust BVA + decision table — box 0–3 × known/unknown (8 rules) through the API', async () => {
  const rules: Array<[number, boolean, number]> = [
    [0, false, 0],
    [0, true, 1],
    [1, false, 0],
    [1, true, 2],
    [2, false, 0],
    [2, true, 3],
    [3, false, 0],
    [3, true, 3],
  ];
  for (const [from, known, to] of rules) {
    const token = await newTrainee();
    const term = terms[from + 3] as string;
    for (let i = 0; i < from; i++) await rateBox(token, term, true);
    assert.equal((await boxesOf(token)).get(term), from, `reach box ${from}`);
    assert.equal(await rateBox(token, term, known), to, `${from} + ${known}`);
    assert.equal((await boxesOf(token)).get(term), to);
  }
  // Out of range (−1, 4) cannot come from the API: the body takes only `known`.
  const token = await session();
  for (const box of [-1, 4]) {
    const res = await v.rate(server, token, terms[0] as string, { known: true, box });
    assert.equal(res.statusCode, 422);
  }
  // …and the table refuses it whatever the writer.
  for (const box of [-1, 4]) {
    await assert.rejects(
      withTenant(
        dbs.db,
        h.BANK_A,
        (tx) => tx`insert into vocab_boxes (tenant_id, user_id, term_id, box)
                   values (${h.BANK_A}, ${ids.trainee}, ${terms[1] as string}, ${box})`,
      ),
      /vocab_boxes_box_check/,
    );
  }
});

// box × answer × device × term (0 first, 1 middle, 2 last): 12 rows, every pair of values.
const PAIRWISE: ReadonlyArray<readonly [number, 0 | 1, 0 | 1, 0 | 1 | 2]> = [
  [0, 0, 0, 0],
  [0, 1, 1, 1],
  [0, 0, 0, 2],
  [1, 1, 1, 0],
  [1, 0, 0, 1],
  [1, 1, 1, 2],
  [2, 0, 1, 0],
  [2, 1, 0, 1],
  [2, 0, 1, 2],
  [3, 1, 0, 0],
  [3, 0, 1, 1],
  [3, 1, 0, 2],
];

test('FR-10: pairwise box × answer × device × term — 12 rows cover every pair of values', async () => {
  const sizes = [4, 2, 2, 3];
  for (let i = 0; i < 4; i++) {
    for (let j = i + 1; j < 4; j++) {
      const seen = new Set(PAIRWISE.map((r) => `${r[i]},${r[j]}`));
      assert.equal(seen.size, (sizes[i] as number) * (sizes[j] as number), `pair ${i},${j}`);
    }
  }
  for (const [from, answer, device, termAt] of PAIRWISE) {
    const [user] = await p.addTrainees(dbs, h.BANK_A, 1);
    const me = { id: String(user), bank: h.BANK_A };
    const phone = await h.insertSession(dbs, me, clock.now);
    const desk = await h.insertSession(dbs, me, clock.now);
    const term = terms[[0, 15, 29][termAt] as number] as string;
    for (let i = 0; i < from; i++) await rateBox(phone, term, true);
    const to = await rateBox(device === 0 ? phone : desk, term, answer === 1);
    assert.equal(to, answer === 1 ? Math.min(from + 1, 3) : 0);
    // Both devices see the same box.
    assert.equal((await boxesOf(phone)).get(term), to);
    assert.equal((await boxesOf(desk)).get(term), to);
  }
});

test('FR-10: acceptance — box 3 + «أعرفها» stays 3; another device shows the same boxes', async () => {
  const [user] = await p.addTrainees(dbs, h.BANK_A, 1);
  const me = { id: String(user), bank: h.BANK_A };
  const laptop = await h.insertSession(dbs, me, clock.now);
  for (let i = 0; i < 4; i++) await rateBox(laptop, terms[2] as string, true);
  await rateBox(laptop, terms[4] as string, true);
  await rateBox(laptop, terms[5] as string, false);
  const phone = await h.insertSession(dbs, me, clock.now);
  const seen = await boxesOf(phone);
  assert.equal(seen.get(terms[2] as string), 3);
  assert.equal(seen.get(terms[4] as string), 1);
  assert.equal(seen.get(terms[5] as string), 0);
  assert.deepEqual([...seen], [...(await boxesOf(laptop))]);
  const rows = (await v.boxRows(dbs)).filter((r) => r.user_id === String(user));
  assert.deepEqual(rows.map((r) => r.box).sort(), [0, 1, 3]);
  assert.ok(rows.every((r) => r.tenant_id === h.BANK_A));
});

test('FR-10: the next card — never-rated first, then the lowest box, never the card just rated', async () => {
  const token = await newTrainee();
  const first = vocabRateResultSchema.parse(
    (await v.rate(server, token, terms[0] as string, { known: false })).json(),
  );
  // Box 0 everywhere: the never-rated cards come before the one just rated.
  assert.equal(first.next, terms[1]);
  for (const t of terms.slice(1)) await rateBox(token, t, true);
  // terms[0] is the only box-0 card left.
  assert.equal(vocabViewSchema.parse((await v.view(server, token)).json()).next, terms[0]);
  clock.now += 10;
  const again = await v.rate(server, token, terms[0] as string, { known: false });
  // Just rated: skipped; the rest are box 1, least recently reviewed first (terms[1]).
  assert.equal(vocabRateResultSchema.parse(again.json()).next, terms[1]);
  await rateBox(token, terms[7] as string, false);
  // Two box-0 cards: terms[7] was rated last, so terms[0] comes next.
  assert.equal(vocabViewSchema.parse((await v.view(server, token)).json()).next, terms[0]);
});

test('FR-10: malformed, unknown, draft and non-term ids → the same 404; nothing stored', async () => {
  const token = await session();
  const draftId = randomUUID();
  const draft = { term: 'draft', ar: 'مسودة', definition: 'A draft.' };
  await dbs.owner`insert into content_items (id, kind, position) values (${draftId}, 'term', 99)`;
  await dbs.owner`insert into content_versions (item_id, version, status, body)
                  values (${draftId}, 1, 'draft', ${dbs.owner.json(draft)})`;
  try {
    const [unit] = await dbs.owner`select id from content_published where kind = 'unit' limit 1`;
    const bad = ['not-a-uuid', "1' or '1'='1", randomUUID(), String(unit?.id), draftId];
    const bodies = new Set<string>();
    for (const id of bad) {
      const res = await v.rate(server, token, encodeURIComponent(id), { known: true });
      assert.equal(res.statusCode, 404, id);
      bodies.add(res.body);
    }
    assert.equal(bodies.size, 1);
    const view = vocabViewSchema.parse((await v.view(server, token)).json());
    assert.ok(!view.cards.some((c) => c.id === draftId));
  } finally {
    await dbs.owner`delete from content_versions where item_id = ${draftId}`;
    await dbs.owner`delete from content_items where id = ${draftId}`;
  }
  assert.equal((await v.boxRows(dbs)).length, 0);
});

test('FR-10: invalid bodies → 422 (problem+json), malformed or oversized → 400; nothing stored', async () => {
  const token = await session();
  const term = terms[0] as string;
  const cases: Array<[string, unknown]> = [
    ['empty object', {}],
    ['known "true"', { known: 'true' }],
    ['known 1', { known: 1 }],
    ['known null', { known: null }],
    ['extra field', { known: true, box: 3 }],
    ['array', [true]],
    ['bare boolean', 'true'],
    ['injection', { known: "true'; drop table vocab_boxes; --" }],
  ];
  for (const [name, payload] of cases) {
    const res = await v.rate(server, token, term, payload);
    assert.equal(res.statusCode, 422, name);
    assert.match(String(res.headers['content-type']), /problem\+json/, name);
  }
  assert.equal((await v.rate(server, token, term, '{"known":')).statusCode, 400);
  const huge = { known: true, pad: 'x'.repeat(2000) };
  assert.equal((await v.rate(server, token, term, huge)).statusCode, 400);
  assert.equal((await v.boxRows(dbs)).length, 0);
});

test('FR-10: role matrix — no session 401; manager, bank admin, platform admin 403', async () => {
  const cases: Array<[h.UserKey | 'none', number]> = [
    ['none', 401],
    ['manager', 403],
    ['admin', 403],
    ['platform', 403],
    ['trainee', 200],
  ];
  for (const [who, status] of cases) {
    const token = who === 'none' ? undefined : await session(who);
    assert.equal((await v.view(server, token)).statusCode, status, `${who} GET`);
    const res = await v.rate(server, token, terms[0] as string, { known: true });
    assert.equal(res.statusCode, status, `${who} PUT`);
  }
  assert.equal((await v.boxRows(dbs)).length, 1);
});

test('FR-10/FR-03: another bank never sees or changes a box (API and RLS)', async () => {
  const tokenA = await session();
  for (let i = 0; i < 3; i++) await rateBox(tokenA, terms[0] as string, true);
  const tokenB = await session('traineeB');
  assert.equal((await boxesOf(tokenB)).get(terms[0] as string), 0);
  assert.equal(await rateBox(tokenB, terms[0] as string, true), 1);
  assert.equal((await boxesOf(tokenA)).get(terms[0] as string), 3);
  await withTenant(dbs.db, h.BANK_B, async (tx) => {
    const seen = await tx`select box from vocab_boxes where user_id = ${ids.trainee}`;
    assert.equal(seen.length, 0);
    const changed = await tx`update vocab_boxes set box = 0 where user_id = ${ids.trainee}`;
    assert.equal(changed.count, 0);
  });
  await assert.rejects(
    withTenant(
      dbs.db,
      h.BANK_B,
      (tx) => tx`insert into vocab_boxes (tenant_id, user_id, term_id, box)
                 values (${h.BANK_A}, ${ids.trainee}, ${terms[9] as string}, 3)`,
    ),
    /row-level security/,
  );
  // The app role cannot move a row to another user or bank.
  await assert.rejects(
    withTenant(dbs.db, h.BANK_A, (tx) => tx`update vocab_boxes set tenant_id = ${h.BANK_B}`),
    /permission denied/,
  );
});

test('FR-10: concurrency — parallel ratings of one term never lose an update', async () => {
  for (const [n, expected] of [
    [2, 2],
    [3, 3],
    [10, 3],
  ] as const) {
    const token = await newTrainee();
    const term = terms[n] as string;
    const res = await Promise.all(
      Array.from({ length: n }, () => v.rate(server, token, term, { known: true })),
    );
    assert.ok(res.every((r) => r.statusCode === 200));
    const boxes = res.map((r) => vocabRateResultSchema.parse(r.json()).box).sort();
    // Each rating saw the one before it: boxes 1, 2, 3, 3, …
    assert.deepEqual(
      boxes,
      Array.from({ length: n }, (_, i) => Math.min(i + 1, 3)),
    );
    assert.equal((await boxesOf(token)).get(term), expected);
  }
});

test('FR-10: property — for any sequence of answers the box is in [0, 3] and equals the model', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
      fc.integer({ min: 0, max: 29 }),
      async (answers, at) => {
        const token = await newTrainee();
        const term = terms[at] as string;
        for (const [i, known] of answers.entries()) {
          const box = await rateBox(token, term, known);
          assert.ok(box >= 0 && box <= 3);
          assert.equal(box, v.modelBox(answers.slice(0, i + 1)));
        }
        assert.equal((await boxesOf(token)).get(term), v.modelBox(answers));
      },
    ),
    { numRuns: 20 },
  );
});
