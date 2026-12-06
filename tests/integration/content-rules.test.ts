// T-07 / FR-21 (model): database rules on content even for the owner — status transition decision
// table, immutable published bodies, version numbering, parent kinds, and the SQL backstop of the
// FR-21 limits (robust BVA, kind × status × validity). Every case runs in a rolled-back transaction.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { CONTENT_KINDS, CONTENT_PARENT, type ContentKind } from '@beh/shared';
import type { TransactionSql } from 'postgres';
import { opts, question, s, stepOpts, VALID, variant } from '../unit/content-fixtures.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
const { db, owner } = dbs;

before(() => h.prepare(dbs));
after(async () => {
  await db.end();
  await owner.end();
});

class Rollback extends Error {}

/** Runs `fn` as the owner and rolls back; 'ok' or the SQLSTATE of the failure. */
async function attempt(fn: (tx: TransactionSql) => Promise<unknown>): Promise<string> {
  try {
    await owner.begin(async (tx) => {
      await fn(tx);
      throw new Rollback();
    });
  } catch (e) {
    if (e instanceof Rollback) return 'ok';
    return String((e as { code?: string }).code);
  }
  return 'committed';
}

/** A new item of `kind` (with a fresh parent of the right kind when it needs one). */
async function newItem(tx: TransactionSql, kind: ContentKind): Promise<string> {
  const parentKind = CONTENT_PARENT[kind];
  const parent = parentKind ? await newItem(tx, parentKind) : null;
  const id = randomUUID();
  await tx`insert into content_items (id, kind, parent_id, position) values (${id}, ${kind}, ${parent}, 1)`;
  return id;
}

const addVersion = (
  tx: TransactionSql,
  id: string,
  version: number,
  status: string,
  body: unknown,
) =>
  tx`insert into content_versions (item_id, version, status, body)
     values (${id}, ${version}, ${status}, ${tx.json(body as Parameters<typeof tx.json>[0])})`;

/** Inserts a quiz question with version 1 in `status` (reached through the allowed path). */
async function quizIn(tx: TransactionSql, status: string): Promise<string> {
  const id = await newItem(tx, 'quiz_q');
  await addVersion(tx, id, 1, status === 'draft' ? 'draft' : 'published', VALID.quiz_q);
  if (status === 'archived')
    await tx`update content_versions set status = 'archived' where item_id = ${id}`;
  return id;
}

test('FR-21: decision table — status from × to × body change (18 rules)', async () => {
  const STATUSES = ['draft', 'published', 'archived'];
  const changed = question({ text: 'Edited text?' });
  let rules = 0;
  for (const from of STATUSES) {
    for (const to of STATUSES) {
      for (const bodyChange of [false, true]) {
        const allowed =
          from === 'draft' ||
          (!bodyChange && (to === from || (from === 'published' && to === 'archived')));
        const got = await attempt(async (tx) => {
          const id = await quizIn(tx, from);
          const body = tx.json(bodyChange ? changed : VALID.quiz_q);
          await tx`update content_versions set status = ${to}, body = ${body} where item_id = ${id}`;
        });
        assert.equal(got, allowed ? 'ok' : '23514', `${from} → ${to}, body change ${bodyChange}`);
        rules += 1;
      }
    }
  }
  assert.equal(rules, 18);
});

test('FR-21: editing a published question = new version; v1 body and published_at stay as they were', async () => {
  const flow = await attempt(async (tx) => {
    const id = await quizIn(tx, 'published');
    const [v1] = await tx`select body, published_at from content_versions where item_id = ${id}`;
    await addVersion(tx, id, 2, 'draft', question({ text: 'Edited?' }));
    await tx`update content_versions set status = 'archived' where item_id = ${id} and version = 1`;
    await tx`update content_versions set status = 'published' where item_id = ${id} and version = 2`;
    const rows = await tx`select version, status::text, body, published_at from content_versions
                          where item_id = ${id} order by version`;
    assert.deepEqual(
      rows.map((r) => [r.version, r.status]),
      [
        [1, 'archived'],
        [2, 'published'],
      ],
    );
    assert.deepEqual([rows[0]?.body, rows[0]?.published_at], [v1?.body, v1?.published_at]);
    assert.ok(rows[1]?.published_at instanceof Date);
  });
  assert.equal(flow, 'ok');
});

type Case = [string, (tx: TransactionSql, id: string) => Promise<unknown>, string];

test('FR-21: one published version per item, numbering 1, 2, 3, new rows never archived', async () => {
  const cases: Case[] = [
    ['second published', (tx, id) => addVersion(tx, id, 2, 'published', VALID.quiz_q), '23505'],
    ['v2 draft', (tx, id) => addVersion(tx, id, 2, 'draft', VALID.quiz_q), 'ok'],
    ['gap to v3', (tx, id) => addVersion(tx, id, 3, 'draft', VALID.quiz_q), '23514'],
    ['repeat v1', (tx, id) => addVersion(tx, id, 1, 'draft', VALID.quiz_q), '23514'],
    ['v0', (tx, id) => addVersion(tx, id, 0, 'draft', VALID.quiz_q), '23514'],
    ['insert archived', (tx, id) => addVersion(tx, id, 2, 'archived', VALID.quiz_q), '23514'],
    [
      'renumber',
      (tx, id) => tx`update content_versions set version = 5 where item_id = ${id}`,
      '23514',
    ],
    [
      'move',
      (tx, id) => tx`update content_versions set item_id = gen_random_uuid() where item_id = ${id}`,
      '23514',
    ],
  ];
  for (const [name, fn, want] of cases) {
    assert.equal(await attempt(async (tx) => fn(tx, await quizIn(tx, 'published'))), want, name);
  }
});

test('FR-21: only drafts can be deleted (published and archived bodies back historic attempts)', async () => {
  for (const [status, want] of [
    ['draft', 'ok'],
    ['published', '23514'],
    ['archived', '23514'],
  ] as const) {
    const got = await attempt(async (tx) => {
      const id = await quizIn(tx, status);
      await tx`delete from content_versions where item_id = ${id}`;
    });
    assert.equal(got, want, status);
  }
});

test('FR-21: parent kinds — phrase/quiz under a unit, step under a scenario, others top level', async () => {
  for (const kind of CONTENT_KINDS) {
    for (const parentKind of [null, 'unit', 'scenario'] as const) {
      const want = (CONTENT_PARENT[kind] ?? null) === parentKind ? 'ok' : '23514';
      const got = await attempt(async (tx) => {
        const parent = parentKind ? await newItem(tx, parentKind) : null;
        await tx`insert into content_items (id, kind, parent_id, position)
                 values (${randomUUID()}, ${kind}, ${parent}, 1)`;
      });
      assert.equal(got, want, `${kind} under ${parentKind}`);
    }
  }
  const moves: Case[] = [
    ['reorder', (tx, id) => tx`update content_items set position = 7 where id = ${id}`, 'ok'],
    [
      'change kind',
      (tx, id) => tx`update content_items set kind = 'final_q' where id = ${id}`,
      '23514',
    ],
    [
      're-parent',
      (tx, id) => tx`update content_items set parent_id = null where id = ${id}`,
      '23514',
    ],
    ['position 0', (tx, id) => tx`update content_items set position = 0 where id = ${id}`, '23514'],
  ];
  for (const [name, fn, want] of moves) {
    assert.equal(await attempt(async (tx) => fn(tx, await newItem(tx, 'quiz_q'))), want, name);
  }
});

type Bva = [string, Record<string, unknown>, boolean];
const inRange = (v: unknown, lo: number, hi: number) =>
  typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
const QUESTION_BVA: Bva[] = [
  ...[0, 1, 2, 499, 500, 501].map((n): Bva => [`text ${n}`, { text: s(n) }, inRange(n, 1, 500)]),
  ...[1, 2, 3, 5, 6, 7].map(
    (n): Bva => [`${n} options`, { options: opts(n), correct: n - 1 }, inRange(n, 2, 6)],
  ),
  ...[0, 1, 300, 301].map(
    (n): Bva => [`option text ${n}`, { options: [s(n), 'b'], correct: 1 }, inRange(n, 1, 300)],
  ),
  ...[-1, 0, 2, 3, 0.5, '0'].map((c): Bva => [`correct ${c}`, { correct: c }, inRange(c, 0, 2)]),
  ...[0, 1, 2, 4, 5, 6, 2.5, '3'].map((w): Bva => [`weight ${w}`, { weight: w }, inRange(w, 1, 5)]),
  ['options not an array', { options: 'a,b' }, false],
  ['option not a string', { options: ['a', 2] }, false],
];

test('FR-21: SQL backstop, robust BVA — text, options, option text, correct, weight', async () => {
  for (const kind of ['quiz_q', 'placement_q', 'final_q'] as const) {
    for (const [name, over, valid] of QUESTION_BVA) {
      const got = await attempt(async (tx) =>
        addVersion(tx, await newItem(tx, kind), 1, 'draft', { ...VALID[kind], ...over }),
      );
      assert.equal(got, valid ? 'ok' : '23514', `${kind} ${name}`);
    }
  }
  for (const [name, options, valid] of [
    ['1 option', stepOpts(1), false],
    ['2 options', stepOpts(2), true],
    ['6 options', stepOpts(6), true],
    ['7 options', stepOpts(7), false],
    ['grade 3', stepOpts(2).map((o) => ({ ...o, grade: 3 })), false],
    ['option text 301', stepOpts(2).map((o) => ({ ...o, text: s(301) })), false],
  ] as const) {
    const got = await attempt(async (tx) =>
      addVersion(tx, await newItem(tx, 'step'), 1, 'draft', { ...VALID.step, options }),
    );
    assert.equal(got, valid ? 'ok' : '23514', `step ${name}`);
  }
});

test('FR-21: kind × inserted status × body validity (48 combinations)', async () => {
  let cells = 0;
  for (const kind of CONTENT_KINDS) {
    for (const status of ['draft', 'published', 'archived']) {
      for (const valid of [true, false]) {
        const body = valid ? VALID[kind] : variant(kind, 'empty');
        const got = await attempt(async (tx) =>
          addVersion(tx, await newItem(tx, kind), 1, status, body),
        );
        const want = valid && status !== 'archived' ? 'ok' : '23514';
        assert.equal(got, want, `${kind} × ${status} × ${valid ? 'valid' : 'invalid'}`);
        cells += 1;
      }
    }
  }
  assert.equal(cells, 48);
  const notObject = await attempt(async (tx) =>
    addVersion(tx, await newItem(tx, 'term'), 1, 'draft', ['a']),
  );
  assert.equal(notObject, '23514');
});
