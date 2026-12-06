// T-23 / FR-21 (critical) negative security tests: every editor endpoint × every non-platform
// role (401 without a session, 403 for trainee, manager, bank_admin of bank A and of bank B, and
// for a platform admin who has not acknowledged the privacy notice); content is global, so a
// "cross-bank" id is the same id seen from another bank — still 403. Below the API: beh_app has
// no write on content and no read of drafts, the editor functions refuse any session that is not
// a live platform admin's (42501), and the internal helpers are not callable at all.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { PRIVACY_ACK_REQUIRED } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { VALID } from '../unit/content-fixtures.ts';
import * as a from './admin-helpers.ts';
import * as c from './content-helpers.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
let server: FastifyInstance;
let ids: Record<h.UserKey, string>;
let ed: c.Editor;
let itemId: string;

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
  itemId = (await ed.create('term')).id;
});
after(async () => {
  await h.reset(dbs);
  await c.restoreContent(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const endpoints = (): Array<[c.Method, string, unknown]> => [
  ['GET', c.urlKind('term'), undefined],
  ['POST', c.urlKind('term'), { parentId: null, body: VALID.term }],
  ['GET', c.urlItem('term', itemId), undefined],
  ['PUT', c.urlItem('term', itemId), { body: VALID.term }],
  ['DELETE', c.urlItem('term', itemId), undefined],
  ['POST', `${c.urlItem('term', itemId)}/archive`, undefined],
  ['PUT', `${c.urlKind('term')}/order`, { parentId: null, ids: [itemId] }],
  ['POST', c.PUBLISH, { id: itemId, version: 1 }],
];

test('FR-21: every endpoint × role — 401 without a session, 403 for every bank role (both banks)', async () => {
  const roles: Array<[h.UserKey | null, number]> = [
    [null, 401],
    ['trainee', 403],
    ['manager', 403],
    ['admin', 403],
    ['adminB', 403],
    ['traineeB', 403],
  ];
  let cells = 0;
  for (const [role, want] of roles) {
    const token = role ? await a.seeded(dbs, ids, role) : undefined;
    for (const [method, url, payload] of endpoints()) {
      const res = await c.call(server, method, url, token, payload);
      assert.equal(res.statusCode, want, `${role} ${method} ${url}`);
      cells++;
    }
  }
  assert.equal(cells, 48);
  const stored = await c.storedVersions(dbs, itemId);
  assert.deepEqual(
    stored.map((v) => v.status),
    ['draft'],
    'nothing changed',
  );
  assert.equal((await c.auditRows(dbs)).length, 1, 'only the set-up create was audited');
});

test('FR-23: a platform admin who has not acknowledged the notice gets 403 on every endpoint', async () => {
  await h.reset(dbs);
  ids = await h.seed(dbs, { acked: false });
  const token = await a.seeded(dbs, ids, 'platform');
  for (const [method, url, payload] of endpoints()) {
    const res = await c.call(server, method, url, token, payload);
    assert.deepEqual([res.statusCode, res.json().type], [403, PRIVACY_ACK_REQUIRED], url);
  }
});

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return String((e as { code?: string }).code);
  }
};

test('FR-21: beh_app cannot write content or read drafts directly (42501)', async () => {
  const { db } = dbs;
  const id = randomUUID();
  const body = db.json(VALID.term as never);
  const cases = [
    db`insert into content_items (id, kind, position) values (${id}, 'term', 1)`,
    db`update content_items set position = 2 where id = ${itemId}`,
    db`delete from content_items where id = ${itemId}`,
    db`insert into content_versions (item_id, version, status, body) values (${itemId}, 2, 'draft', ${body})`,
    db`update content_versions set status = 'published' where item_id = ${itemId}`,
    db`delete from content_versions where item_id = ${itemId}`,
    db`select body from content_versions where item_id = ${itemId}`,
    db`truncate content_versions`,
  ];
  for (const [i, q] of cases.entries()) assert.equal(await code(q), '42501', `case ${i}`);
  assert.equal((await db`select 1 from content_released where id = ${itemId}`).length, 0);
});

test('FR-21: the editor functions refuse any session but a live platform admin’s (42501)', async () => {
  const { db } = dbs;
  const at = new Date(a.CLOCK);
  const expired = h.sha256(
    await h.insertSession(dbs, { id: ids.platform, bank: null }, a.CLOCK, 13 * h.HOUR),
  );
  const sessions = [
    h.sha256(await a.seeded(dbs, ids, 'trainee')),
    h.sha256(await a.seeded(dbs, ids, 'admin')),
    h.sha256(await a.seeded(dbs, ids, 'adminB')),
    expired,
    randomBytes(32),
  ];
  const body = db.json(VALID.term as never);
  for (const s of sessions) {
    const calls = [
      db`select platform_content_create(${s}, ${at}, null, 'term', null, ${body})`,
      db`select platform_content_save(${s}, ${at}, null, 'term', ${itemId}, ${body})`,
      db`select platform_content_delete(${s}, ${at}, null, 'term', ${itemId})`,
      db`select platform_content_publish(${s}, ${at}, null, 'term', ${itemId}, 1, ${body})`,
      db`select platform_content_archive(${s}, ${at}, null, 'term', ${itemId})`,
      db`select platform_content_reorder(${s}, ${at}, null, 'term', null, ${[itemId]}::uuid[])`,
      db`select * from platform_content_list(${s}, ${at}, 'term', null, null, 0, 10)`,
      db`select * from platform_content_get(${s}, ${at}, ${itemId})`,
    ];
    for (const [i, q] of calls.entries()) assert.equal(await code(q), '42501', `fn ${i}`);
  }
  assert.deepEqual(
    (await c.storedVersions(dbs, itemId)).map((v) => v.status),
    ['draft'],
  );
});

test('FR-21: the internal helpers of 017 are not callable by beh_app', async () => {
  const { db } = dbs;
  const actor = ids.platform;
  for (const q of [
    db`select content_lock(${itemId}, 'term')`,
    db`select content_audit(${actor}, null, 'content.publish', ${itemId}, '{}')`,
    db`select content_refuse('content_cap')`,
    db`select content_scope_lock('term', null)`,
    db`select content_published_count('term', null)`,
  ]) {
    assert.equal(await code(q), '42501');
  }
});
