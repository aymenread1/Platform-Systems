// T-23 / FR-21 (critical): every FR-21 input through the editor API, on create (POST) and on save
// (PUT): robust BVA of question text 0/1/2/499/500/501, option count 1/2/3/5/6/7, option length
// 0/1/2/299/300/301, correct −1/0/1/n−1/n, weight 0/1/2/4/5/6, for the three question kinds; the
// worst case of the interacting pair (option count × correct index); type classes; the other
// kinds' limits; step options; injection and oversized bodies. Nothing invalid is ever stored.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { ContentKind } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { opts, question, s, stepOpts, VALID } from '../unit/content-fixtures.ts';
import * as a from './admin-helpers.ts';
import * as c from './content-helpers.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
let server: FastifyInstance;
let ed: c.Editor;
let unitId: string;
let scenarioId: string;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  server = await a.buildServer(dbs);
});
beforeEach(async () => {
  await h.reset(dbs);
  await c.restoreContent(dbs);
  const ids = await h.seed(dbs);
  ed = c.editor(server, await a.seeded(dbs, ids, 'platform'));
  unitId = (await ed.live('unit')).id;
  scenarioId = (await ed.live('scenario')).id;
});
after(async () => {
  await h.reset(dbs);
  await c.restoreContent(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const QUESTION_KINDS = ['quiz_q', 'placement_q', 'final_q'] as const;
const parentOf = (kind: ContentKind) =>
  kind === 'quiz_q' || kind === 'phrase' ? unitId : kind === 'step' ? scenarioId : null;

/** The body of `kind` with `over` applied (question kinds keep their extra fields). */
const bodyOf = (kind: ContentKind, over: Record<string, unknown>) => ({ ...VALID[kind], ...over });

/**
 * Sends `body` as a new item and as the new body of an existing draft; both must agree with
 * `ok`. A refused body leaves nothing behind (no item, the draft unchanged).
 */
async function expectBody(kind: ContentKind, body: unknown, ok: boolean, label: string) {
  const before = await c.publishedCount(dbs, kind, parentOf(kind) ?? undefined);
  const res = await ed.call('POST', c.urlKind(kind), { parentId: parentOf(kind), body });
  assert.equal(res.statusCode, ok ? 201 : 422, `create ${kind} ${label}: ${res.body}`);
  const draft = await ed.create(kind, VALID[kind], parentOf(kind));
  const put = await ed.call('PUT', c.urlItem(kind, draft.id), { body });
  assert.equal(put.statusCode, ok ? 200 : 422, `save ${kind} ${label}`);
  if (!ok) assert.deepEqual((await ed.get(kind, draft.id)).body, VALID[kind]);
  assert.equal(await c.publishedCount(dbs, kind, parentOf(kind) ?? undefined), before);
}

test('FR-21: robust BVA of question text, option count, option length and weight (3 kinds)', async () => {
  const cases: Array<[string, Record<string, unknown>, boolean]> = [
    ...[0, 1, 2, 499, 500, 501].map(
      (n) =>
        [`text ${n}`, { text: s(n) }, n >= 1 && n <= 500] as [
          string,
          Record<string, unknown>,
          boolean,
        ],
    ),
    ...[1, 2, 3, 5, 6, 7].map(
      (n) =>
        [`options ${n}`, { options: opts(n), correct: 0 }, n >= 2 && n <= 6] as [
          string,
          Record<string, unknown>,
          boolean,
        ],
    ),
    ...[0, 1, 2, 299, 300, 301].map(
      (n) =>
        [`option length ${n}`, { options: ['ok', s(n), 'fine'] }, n >= 1 && n <= 300] as [
          string,
          Record<string, unknown>,
          boolean,
        ],
    ),
    ...[0, 1, 2, 4, 5, 6].map(
      (n) =>
        [`weight ${n}`, { weight: n }, n >= 1 && n <= 5] as [
          string,
          Record<string, unknown>,
          boolean,
        ],
    ),
  ];
  for (const kind of QUESTION_KINDS) {
    for (const [label, over, ok] of cases) await expectBody(kind, bodyOf(kind, over), ok, label);
  }
});

test('FR-21: worst case option count × correct index (−1, 0, 1, n−1, n) for n = 1…7', async () => {
  let cells = 0;
  for (const n of [1, 2, 3, 5, 6, 7]) {
    for (const correct of [-1, 0, 1, n - 1, n]) {
      const ok = n >= 2 && n <= 6 && correct >= 0 && correct <= n - 1;
      await expectBody(
        'quiz_q',
        question({ options: opts(n), correct }),
        ok,
        `n=${n} c=${correct}`,
      );
      cells++;
    }
  }
  assert.equal(cells, 30);
});

test('FR-21: type classes — wrong types, missing fields and extra keys are refused', async () => {
  const bad: Array<[string, Record<string, unknown>]> = [
    ['correct 1.5', { correct: 1.5 }],
    ['correct "1"', { correct: '1' }],
    ['weight 2.5', { weight: 2.5 }],
    ['weight "3"', { weight: '3' }],
    ['text number', { text: 42 }],
    ['options string', { options: 'a,b' }],
    ['option number', { options: ['a', 2] }],
    ['correct missing', { correct: undefined }],
    ['extra key', { hint: 'x' }],
  ];
  for (const [label, over] of bad) await expectBody('quiz_q', question(over), false, label);
  const poisoned = `{"parentId":"${unitId}","body":{"__proto__":{"admin":true},"text":"x"}}`;
  assert.equal((await ed.call('POST', c.urlKind('quiz_q'), poisoned)).statusCode, 400);
  for (const body of [null, [], 'text', 7]) {
    const res = await ed.call('POST', c.urlKind('quiz_q'), { parentId: unitId, body });
    assert.equal(res.statusCode, 422, JSON.stringify(body));
  }
  await expectBody('final_q', bodyOf('final_q', { level: 'A1' }), false, 'level A1');
  await expectBody('final_q', bodyOf('final_q', { level: 'C1' }), true, 'level C1');
});

test('FR-21: limits of the other kinds (unit, phrase, term, scenario) at n and n+1', async () => {
  const cases: Array<[ContentKind, string, number]> = [
    ['unit', 'title_en', 120],
    ['unit', 'objectives_ar', 500],
    ['phrase', 'en', 300],
    ['phrase', 'ar', 300],
    ['term', 'term', 100],
    ['term', 'definition', 300],
    ['scenario', 'title_ar', 120],
  ];
  for (const [kind, field, max] of cases) {
    for (const [n, ok] of [
      [0, false],
      [1, true],
      [max, true],
      [max + 1, false],
    ] as const) {
      await expectBody(kind, bodyOf(kind, { [field]: s(n) }), ok, `${field} ${n}`);
    }
  }
  for (const [slug, ok] of [
    ['a', false],
    ['ab', true],
    ['Bad', false],
    [s(41), false],
  ] as const) {
    await expectBody('scenario', bodyOf('scenario', { slug }), ok, `slug ${slug}`);
  }
});

test('FR-21: step options — count 1/2/6/7, grade 0–2 with one excellent, feedback 1–300', async () => {
  const step = (options: unknown) => ({ prompt: 'May I help you?', options });
  for (const n of [1, 2, 6, 7])
    await expectBody('step', step(stepOpts(n)), n >= 2 && n <= 6, `n=${n}`);
  const [o1, o2] = stepOpts(2) as unknown as [Record<string, unknown>, Record<string, unknown>];
  await expectBody('step', step([o1, { ...o2, grade: 3 }]), false, 'grade 3');
  await expectBody('step', step([{ ...o1, grade: 1 }, o2]), false, 'no excellent option');
  await expectBody('step', step([o1, { ...o2, feedback_ar: s(301) }]), false, 'feedback 301');
  await expectBody('step', step([o1, { ...o2, feedback_ar: s(300) }]), true, 'feedback 300');
  await expectBody('step', step([o1, { ...o2, id: 'not-a-uuid' }]), false, 'bad option id');
  await expectBody('step', step([o1, { ...o2, text: s(501) }]), false, 'option text 501');
});

test('FR-21: injection is stored as text; paths and ids with SQL are 404/422; oversized → 4xx', async () => {
  const evil = `'); delete from content_items; -- <script>alert(1)</script>`;
  const d = await ed.create(
    'quiz_q',
    question({ text: evil, options: [evil, 'b'], correct: 0 }),
    unitId,
  );
  assert.equal((await ed.get('quiz_q', d.id)).body.text, evil);
  assert.ok((await c.publishedCount(dbs, 'unit')) >= 10, 'nothing was deleted');
  for (const url of [
    c.urlKind("quiz_q';drop table content_items;--"),
    c.urlItem('quiz_q', `${d.id}' or '1'='1`),
    `${c.urlItem('quiz_q', d.id)}?version=1;drop`,
  ]) {
    assert.equal((await ed.call('GET', url)).statusCode, 404, url);
  }
  const parent = await ed.call('POST', c.urlKind('quiz_q'), {
    parentId: '1 or 1=1',
    body: question(),
  });
  assert.equal(parent.statusCode, 422);
  const huge = { parentId: unitId, body: question({ text: s(40_000) }) };
  const res = await ed.call('POST', c.urlKind('quiz_q'), huge);
  assert.ok([400, 413].includes(res.statusCode), String(res.statusCode));
  assert.equal((await ed.call('POST', c.urlKind('quiz_q'), '{"parentId":')).statusCode, 400);
});
