// T-23 / FR-21 (critical): the content editor's main paths through the API — draft → publish →
// edit (new version) → publish (old one archived, its body unchanged), the preview (full body for
// the platform admin, toPublic for the learner view), version history, list filters and pages,
// parent rules, step option ids, reorder, delete, audit rows (ids only), and that a publish is
// what learners see on their very next request (units, phrase cache).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import {
  ANSWER_FIELDS,
  CONTENT_HAS_CHILDREN,
  CONTENT_KINDS,
  CONTENT_PARENT,
  type ContentKind,
  toPublic,
} from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { question, VALID } from '../unit/content-fixtures.ts';
import * as a from './admin-helpers.ts';
import * as c from './content-helpers.ts';
import * as h from './helpers.ts';
import * as ph from './phrases-helpers.ts';
import * as u from './units-helpers.ts';

const dbs = h.openDbs();
let server: FastifyInstance;
let ids: Record<h.UserKey, string>;
let ed: c.Editor;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  server = await a.buildServer(dbs);
});
beforeEach(async () => {
  await h.reset(dbs);
  await c.restoreContent(dbs);
  ids = await h.seed(dbs);
  ed = c.editor(server, await a.seeded(dbs, ids, 'platform'));
});
after(async () => {
  await h.reset(dbs);
  await c.restoreContent(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

test('FR-21: create → draft v1, invisible to learners; save keeps v1; publish makes it live', async () => {
  const d = await ed.create('unit');
  assert.deepEqual([d.version, d.status, d.parentId, d.versions.length], [1, 'draft', null, 1]);
  assert.equal(await c.publishedCount(dbs, 'unit'), 10);
  const edited = { ...VALID.unit, title_en: 'Edited title' };
  const s = await ed.save('unit', d.id, edited);
  assert.deepEqual([s.version, s.status, s.body.title_en], [1, 'draft', 'Edited title']);
  const p = await ed.publish(d.id, 1);
  assert.deepEqual([p.status, p.versions[0]?.publishedAt !== null], ['published', true]);
  assert.equal(await c.publishedCount(dbs, 'unit'), 11);
});

test('FR-21: editing a published item adds draft n+1; publishing it archives n, whose body stays', async () => {
  const { questions } = await c.liveUnit(ed, 1);
  const q = questions[0] as (typeof questions)[0];
  const draft = await ed.save('quiz_q', q.id, question({ text: 'New text?', correct: 2 }));
  assert.deepEqual([draft.version, draft.status], [2, 'draft']);
  const again = await ed.save('quiz_q', q.id, question({ text: 'Newer text?', correct: 2 }));
  assert.equal(again.version, 2, 'a second save updates the same draft');
  const live = await ed.publish(q.id, 2);
  assert.deepEqual(
    live.versions.map((v) => [v.version, v.status]),
    [
      [2, 'published'],
      [1, 'archived'],
    ],
  );
  const v1 = await ed.get('quiz_q', q.id, 1);
  assert.deepEqual([v1.status, v1.body], ['archived', VALID.quiz_q]);
  const stored = await c.storedVersions(dbs, q.id);
  assert.deepEqual(stored[0]?.body, VALID.quiz_q);
});

test('FR-21: preview — full body with answers for the platform admin, learner view without', async () => {
  const unit = await ed.live('unit');
  const scenario = await ed.live('scenario');
  for (const kind of CONTENT_KINDS) {
    const parent = CONTENT_PARENT[kind] === 'scenario' ? scenario.id : unit.id;
    const d = await ed.create(kind, VALID[kind], CONTENT_PARENT[kind] ? parent : null);
    assert.deepEqual(d.body, VALID[kind], kind);
    assert.deepEqual(d.preview, toPublic(kind, VALID[kind] as never), kind);
    const text = JSON.stringify(d.preview);
    for (const f of ANSWER_FIELDS) assert.ok(!text.includes(`"${f}"`), `${kind} preview has ${f}`);
  }
});

test('FR-21: unknown kind, id, version or another kind’s id → 404', async () => {
  const d = await ed.create('term');
  for (const url of [
    c.urlItem('term', randomUUID()),
    c.urlItem('nope', d.id),
    c.urlItem('phrase', d.id),
    c.urlItem('term', 'not-a-uuid'),
    `${c.urlItem('term', d.id)}?version=2`,
    `${c.urlItem('term', d.id)}?version=0`,
    `${c.urlItem('term', d.id)}?version=1e1`,
  ]) {
    assert.equal((await ed.call('GET', url)).statusCode, 404, url);
  }
  assert.equal(
    (await ed.call('PUT', c.urlItem('unit', d.id), { body: VALID.unit })).statusCode,
    404,
  );
  const pub = await ed.call('POST', c.PUBLISH, { id: d.id, version: 7 });
  assert.equal(pub.statusCode, 404);
});

test('FR-21: parent must fit the kind (phrase/quiz → unit, step → scenario, else none) → 404', async () => {
  const unit = await ed.create('unit');
  const scenario = await ed.create('scenario');
  const cases: Array<[ContentKind, string | null, number]> = [
    ['phrase', unit.id, 201],
    ['phrase', null, 404],
    ['phrase', scenario.id, 404],
    ['quiz_q', randomUUID(), 404],
    ['step', scenario.id, 201],
    ['step', unit.id, 404],
    ['unit', unit.id, 404],
    ['term', null, 201],
    ['final_q', scenario.id, 404],
  ];
  for (const [kind, parentId, want] of cases) {
    const res = await ed.call('POST', c.urlKind(kind), { parentId, body: VALID[kind] });
    assert.equal(res.statusCode, want, `${kind} under ${parentId}`);
  }
});

test('FR-21: list — kind, parent and status filters, positions, labels and pages', async () => {
  const { unit } = await c.liveUnit(ed, 3);
  const extra = await ed.create('quiz_q', question({ text: 'Draft question?' }), unit.id);
  const list = async (q: string) => (await ed.call('GET', `${c.urlKind('quiz_q')}?${q}`)).json();
  const all = await list(`parent=${unit.id}`);
  assert.equal(all.total, 4);
  assert.deepEqual(
    all.items.map((i: { position: number }) => i.position),
    [1, 2, 3, 4],
  );
  assert.equal(all.items[3].label, 'Draft question?');
  assert.equal((await list(`parent=${unit.id}&status=draft`)).items[0].id, extra.id);
  assert.equal((await list(`parent=${unit.id}&status=published`)).total, 3);
  const page = await list(`parent=${unit.id}&limit=2&offset=2`);
  assert.deepEqual([page.total, page.items.length], [4, 2]);
  assert.equal((await list('status=archived')).total, 0);
  for (const bad of ['limit=0', 'limit=101', 'offset=-1', 'status=gone', 'parent=x', 'zzz=1']) {
    assert.equal((await ed.call('GET', `${c.urlKind('quiz_q')}?${bad}`)).statusCode, 422, bad);
  }
  assert.equal((await ed.call('GET', c.urlKind('units'))).statusCode, 404);
});

test('FR-21: step options — ids filled in when absent, kept when given, duplicates refused', async () => {
  const sc = await ed.live('scenario');
  const opts = [
    { text: 'Certainly.', grade: 2, feedback_ar: 'ممتاز' },
    { text: 'No.', grade: 0, feedback_ar: 'خطأ' },
  ];
  const d = await ed.create('step', { prompt: 'Hello?', options: opts }, sc.id);
  const got = d.body.options as Array<{ id: string }>;
  assert.equal(new Set(got.map((o) => o.id)).size, 2);
  await ed.publish(d.id, 1);
  const kept = await ed.save('step', d.id, { prompt: 'Hello again?', options: got });
  assert.deepEqual(
    (kept.body.options as Array<{ id: string }>).map((o) => o.id),
    got.map((o) => o.id),
  );
  const dup = [got[0], { ...got[1], id: got[0]?.id }];
  const res = await ed.call('PUT', c.urlItem('step', d.id), {
    body: { prompt: 'x', options: dup },
  });
  assert.equal(res.statusCode, 422);
});

test('FR-21: reorder — exactly the siblings, positions 1..n; any other set → 422', async () => {
  const { unit, questions } = await c.liveUnit(ed, 3);
  const [q1, q2, q3] = questions.map((q) => q.id) as [string, string, string];
  const url = `${c.urlKind('quiz_q')}/order`;
  const put = (p: unknown) => ed.call('PUT', url, p);
  assert.equal((await put({ parentId: unit.id, ids: [q3, q1, q2] })).statusCode, 204);
  const list = (await ed.call('GET', `${c.urlKind('quiz_q')}?parent=${unit.id}`)).json();
  assert.deepEqual(
    list.items.map((i: { id: string }) => i.id),
    [q3, q1, q2],
  );
  for (const ids of [[q1, q2], [q1, q2, q3, randomUUID()], [q1, q1, q2], []]) {
    assert.equal((await put({ parentId: unit.id, ids })).statusCode, 422);
  }
  assert.equal((await put({ parentId: randomUUID(), ids: [q1] })).statusCode, 422);
});

test('FR-21: delete — a draft only; a never-published item goes, a unit with children stays (409)', async () => {
  const unit = await ed.create('unit');
  await ed.create('phrase', VALID.phrase, unit.id);
  const res = await ed.call('DELETE', c.urlItem('unit', unit.id));
  assert.deepEqual([res.statusCode, res.json().type], [409, CONTENT_HAS_CHILDREN]);
  const term = await ed.live('term');
  await ed.save('term', term.id, { ...VALID.term, term: 'SWIFT' });
  assert.equal((await ed.call('DELETE', c.urlItem('term', term.id))).statusCode, 204);
  assert.deepEqual(
    (await ed.get('term', term.id)).versions.map((v) => v.status),
    ['published'],
  );
  const lone = await ed.create('term');
  assert.equal((await ed.call('DELETE', c.urlItem('term', lone.id))).statusCode, 204);
  assert.equal((await ed.call('GET', c.urlItem('term', lone.id))).statusCode, 404);
  assert.equal((await ed.call('DELETE', c.urlItem('term', lone.id))).statusCode, 404);
});

test('FR-22: every editor action is audited with ids only (no body text)', async () => {
  const d = await ed.create('term');
  await ed.save('term', d.id, { ...VALID.term, definition: 'Secret words here.' });
  await ed.publish(d.id, 1);
  await ed.save('term', d.id, VALID.term);
  await ed.call('DELETE', c.urlItem('term', d.id));
  await ed.archive('term', d.id);
  const rows = await c.auditRows(dbs);
  assert.deepEqual(
    rows.map((r) => r.action),
    [
      'content.create',
      'content.update',
      'content.publish',
      'content.update',
      'content.delete',
      'content.archive',
    ],
  );
  for (const r of rows) {
    assert.deepEqual([r.tenant_id, r.actor_id, r.target], [null, ids.platform, `content:${d.id}`]);
    assert.ok(!JSON.stringify(r.meta).includes('Secret'));
  }
  assert.deepEqual(rows[2]?.meta, { kind: 'term', version: 1 });
});

test('FR-21: a publish is what trainees see on the next request (unit quiz, phrase cache)', async () => {
  const trainee = await a.seeded(dbs, ids, 'trainee');
  const [unit] = await u.unitKeys(dbs);
  const q = unit?.questions[0] as u.QuizKey;
  await ed.save('quiz_q', q.id, question({ text: 'Brand new wording?' }));
  const before = (await u.get(server, u.urlUnit(unit?.id as string), trainee)).json();
  assert.notEqual(before.questions[0].text, 'Brand new wording?', 'a draft is never shown');
  await ed.publish(q.id, 2);
  const after = (await u.get(server, u.urlUnit(unit?.id as string), trainee)).json();
  assert.deepEqual(
    [after.questions[0].text, after.questions[0].version],
    ['Brand new wording?', 2],
  );
  const [p] = await ph.seededPhrases(dbs);
  assert.equal((await ph.parsed(server, trainee, { q: 'zebra crossing' })).phrases.length, 0);
  await ed.save('phrase', p?.id as string, { en: 'Zebra crossing ahead.', ar: 'ممر مشاة' });
  await ed.publish(p?.id as string, 2);
  const hits = (await ph.parsed(server, trainee, { q: 'zebra crossing' })).phrases;
  assert.deepEqual(
    hits.map((x) => x.id),
    [p?.id],
  );
});
