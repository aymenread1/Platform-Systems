// T-23 / FR-21 (critical): publish-time rules. Caps by BVA — placement questions 49/50/51
// (PLACEMENT_MAX_QUESTIONS), quiz questions per unit 19/20/21 (UNIT_QUIZ_MAX), steps per scenario
// 20/21 (SCENARIO_MAX_STEPS) — and the final pool 21/20/19 on archive (the final draws 20); a new
// version of an item already counted never trips a cap; 10 parallel publishes at cap − 1 → one;
// a child only under a published parent; archiving a parent archives its children; a body that
// fails the shared schema is never published (server), and the SQL backstops (stale body, step
// option ids) hold when the function is called directly.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import {
  CONTENT_CAP,
  CONTENT_INVALID,
  CONTENT_PARENT_UNPUBLISHED,
  CONTENT_POOL,
  FINAL_QUESTIONS,
  PLACEMENT_MAX_QUESTIONS,
  SCENARIO_MAX_STEPS,
  UNIT_QUIZ_MAX,
} from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { question, stepOpts, VALID } from '../unit/content-fixtures.ts';
import * as a from './admin-helpers.ts';
import * as c from './content-helpers.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
let server: FastifyInstance;
let ed: c.Editor;
let token: string;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  server = await a.buildServer(dbs);
});
beforeEach(async () => {
  await h.reset(dbs);
  await c.restoreContent(dbs);
  const ids = await h.seed(dbs);
  token = await a.seeded(dbs, ids, 'platform');
  ed = c.editor(server, token);
});
after(async () => {
  await h.reset(dbs);
  await c.restoreContent(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const publishRes = (id: string, version: number) => ed.call('POST', c.PUBLISH, { id, version });

async function expect409(res: { statusCode: number; json(): { type: string } }, type: string) {
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().type, type);
}

test('FR-21: placement questions cap — publishing the 50th passes, the 51st is refused', async () => {
  const have = await c.publishedCount(dbs, 'placement_q');
  await c.bulkPublished(dbs, 'placement_q', null, PLACEMENT_MAX_QUESTIONS - 1 - have);
  const fiftieth = await ed.create('placement_q');
  assert.equal((await publishRes(fiftieth.id, 1)).statusCode, 200);
  assert.equal(await c.publishedCount(dbs, 'placement_q'), 50);
  const extra = await ed.create('placement_q');
  await expect409(await publishRes(extra.id, 1), CONTENT_CAP);
  await ed.save('placement_q', fiftieth.id, { ...VALID.placement_q, text: 'Reworded?' });
  assert.equal(
    (await publishRes(fiftieth.id, 2)).statusCode,
    200,
    'a new version is not a new item',
  );
  await ed.archive('placement_q', fiftieth.id);
  assert.equal((await publishRes(extra.id, 1)).statusCode, 200);
  assert.equal(await c.publishedCount(dbs, 'placement_q'), 50);
});

test('FR-21: quiz questions per unit cap 19 → 20 passes, 21 refused; other units unaffected', async () => {
  const unit = await ed.live('unit');
  await c.bulkPublished(dbs, 'quiz_q', unit.id, UNIT_QUIZ_MAX - 1);
  const q20 = await ed.create('quiz_q', question(), unit.id);
  assert.equal((await publishRes(q20.id, 1)).statusCode, 200);
  const q21 = await ed.create('quiz_q', question(), unit.id);
  await expect409(await publishRes(q21.id, 1), CONTENT_CAP);
  assert.equal(await c.publishedCount(dbs, 'quiz_q', unit.id), 20);
  const other = await ed.live('unit');
  assert.equal(
    (
      await ed.call('POST', c.PUBLISH, {
        id: (await ed.create('quiz_q', question(), other.id)).id,
        version: 1,
      })
    ).statusCode,
    200,
  );
});

test('FR-21: steps per scenario cap 20 passes, 21 refused', async () => {
  const sc = await ed.live('scenario');
  await c.bulkPublished(dbs, 'step', sc.id, SCENARIO_MAX_STEPS - 1);
  const s20 = await ed.create('step', VALID.step, sc.id);
  assert.equal((await publishRes(s20.id, 1)).statusCode, 200);
  const s21 = await ed.create('step', VALID.step, sc.id);
  await expect409(await publishRes(s21.id, 1), CONTENT_CAP);
});

test('FR-21: final pool — archiving at 21 leaves 20; at 20 refused; drafts and new versions pass', async () => {
  const pool = await dbs.owner`select id from content_published where kind = 'final_q' order by id`;
  const keep = pool.slice(0, FINAL_QUESTIONS + 1).map((r) => String(r.id));
  await dbs.owner`update content_versions set status = 'archived'
                  where status = 'published' and item_id in (
                    select id from content_items where kind = 'final_q' and id <> all(${keep}::uuid[]))`;
  assert.equal(await c.publishedCount(dbs, 'final_q'), 21);
  assert.equal(
    (await ed.call('POST', `${c.urlItem('final_q', keep[0] as string)}/archive`)).statusCode,
    200,
  );
  assert.equal(await c.publishedCount(dbs, 'final_q'), 20);
  const res = await ed.call('POST', `${c.urlItem('final_q', keep[1] as string)}/archive`);
  await expect409(res, CONTENT_POOL);
  assert.equal(await c.publishedCount(dbs, 'final_q'), 20);
  const draft = await ed.create('final_q');
  assert.equal(
    (await ed.call('POST', `${c.urlItem('final_q', draft.id)}/archive`)).statusCode,
    200,
  );
  const edit = await ed.save('final_q', keep[1] as string, { ...VALID.final_q, text: 'Edited?' });
  assert.equal((await publishRes(edit.id, edit.version)).statusCode, 200);
  assert.equal(await c.publishedCount(dbs, 'final_q'), 20);
});

test('FR-21: 10 parallel publishes of different drafts at cap − 1 → exactly one passes', async () => {
  const have = await c.publishedCount(dbs, 'placement_q');
  await c.bulkPublished(dbs, 'placement_q', null, PLACEMENT_MAX_QUESTIONS - 1 - have);
  const drafts = [];
  for (let i = 0; i < 10; i++) drafts.push(await ed.create('placement_q'));
  const res = await Promise.all(drafts.map((d) => publishRes(d.id, 1)));
  assert.deepEqual(res.map((r) => r.statusCode).sort(), [200, ...Array(9).fill(409)]);
  assert.equal(await c.publishedCount(dbs, 'placement_q'), PLACEMENT_MAX_QUESTIONS);
});

test('FR-21: a child is published only under a published parent; archiving a parent archives its children', async () => {
  const unit = await ed.create('unit');
  const phrase = await ed.create('phrase', VALID.phrase, unit.id);
  await expect409(await publishRes(phrase.id, 1), CONTENT_PARENT_UNPUBLISHED);
  await ed.publish(unit.id, 1);
  await ed.publish(phrase.id, 1);
  const quiz = await ed.create('quiz_q', question(), unit.id);
  const archived = await ed.archive('unit', unit.id);
  assert.equal(archived.status, 'archived');
  for (const [kind, id] of [
    ['phrase', phrase.id],
    ['quiz_q', quiz.id],
  ] as const) {
    assert.deepEqual(
      (await ed.get(kind, id)).versions.map((v) => v.status),
      ['archived'],
    );
  }
  assert.equal(await c.publishedCount(dbs, 'phrase', unit.id), 0);
});

test('FR-21: a draft that fails the shared schema (written behind the API) is never published', async () => {
  const unit = await ed.live('unit');
  const q = await ed.create('quiz_q', question(), unit.id);
  await dbs.owner`update content_versions set body = ${dbs.owner.json({ ...question(), hint: 'x' })}
                  where item_id = ${q.id}`;
  await expect409(await publishRes(q.id, 1), CONTENT_INVALID);
  const sc = await ed.live('scenario');
  const st = await ed.create('step', VALID.step, sc.id);
  const [o1, o2] = stepOpts(2);
  const dup = { prompt: 'Hi?', options: [o1, { ...o2, id: o1?.id }] };
  await dbs.owner`update content_versions set body = ${dbs.owner.json(dup as never)}
                  where item_id = ${st.id}`;
  await expect409(await publishRes(st.id, 1), CONTENT_INVALID);
  assert.equal((await ed.get('step', st.id)).preview, null, 'an invalid body has no preview');
});

test('FR-21: SQL backstops — a body changed since validation (stale) and step option ids', async () => {
  const sid = h.sha256(token);
  const at = new Date(a.CLOCK);
  const publish = async (kind: string, id: string, body: unknown) => {
    try {
      await dbs.db`select platform_content_publish(${sid}, ${at}, '127.0.0.1', ${kind}, ${id}, 1,
                                                   ${dbs.db.json(body as never)})`;
      return 'ok';
    } catch (e) {
      return String((e as { constraint_name?: string }).constraint_name);
    }
  };
  const term = await ed.create('term');
  assert.equal(await publish('term', term.id, { ...VALID.term, term: 'Other' }), 'content_stale');
  const sc = await ed.live('scenario');
  const st = await ed.create('step', VALID.step, sc.id);
  const [o1, o2] = stepOpts(2);
  const dup = { prompt: 'Hi?', options: [o1, { ...o2, id: o1?.id }] };
  await dbs.owner`update content_versions set body = ${dbs.owner.json(dup as never)}
                  where item_id = ${st.id}`;
  assert.equal(await publish('step', st.id, dup), 'content_invalid');
  assert.equal(await publish('term', term.id, VALID.term), 'ok');
});
