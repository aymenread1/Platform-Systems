// T-23 review fixes (FR-21 with FR-18/19, FR-11, FR-08), migration 019: archiving content never
// breaks work already under way or a certificate already earned.
// - Final eligibility counts units the trainee completed whenever they were released, so archiving
//   a completed unit mid-final still issues the certificate; the published units never drop
//   below 7 (FINAL_UNITS_REQUIRED) — floor BVA 9 → 8 → 7 → refused.
// - A scenario archived mid-run is still graded from the run's pinned versions (replay too); a
//   new run of it is 404.
// - A placement question archived while the test is open → 409 PLACEMENT_STALE (the page
//   reloads), never 422; a question id that was never released stays 422.
// - Publish / archive / reorder take the scope lock before the item lock (no deadlock under a
//   mixed parallel load: never a 500); a deadlock or serialization failure is a 503 to retry;
//   a new item's position is clamped at the 10,000 ceiling instead of failing the check.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { CONTENT_POOL, FINAL_UNITS_REQUIRED, PLACEMENT_STALE } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { VALID } from '../unit/content-fixtures.ts';
import * as a from './admin-helpers.ts';
import * as c from './content-helpers.ts';
import * as f from './final-helpers.ts';
import * as h from './helpers.ts';
import * as p from './placement-helpers.ts';
import * as sc from './scenarios-helpers.ts';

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

const units = async () =>
  (await dbs.owner`select id from content_published where kind = 'unit' order by position, id`).map(
    (r) => String(r.id),
  );
const archiveRes = (kind: string, id: string) => ed.call('POST', `${c.urlItem(kind, id)}/archive`);

test('FR-19: a completed unit archived during the final still counts — the pass issues the certificate', async () => {
  const api = { server, dbs, clock };
  const user = await f.trainee(dbs, h.BANK_A, FINAL_UNITS_REQUIRED);
  const key = await f.answerKey(dbs);
  const { attempt } = await f.start(api, user);
  assert.ok(attempt);
  const [first] = await units();
  assert.equal((await archiveRes('unit', first as string)).statusCode, 200);
  const sub = await f.submit(api, user, attempt.id, f.sheetFor(attempt, key, 40));
  assert.equal(sub.statusCode, 201);
  assert.equal(sub.json().passed, true);
  assert.match(String(sub.json().certificate), /^IC-BE-/);
  const view = (await f.call(api, user, 'GET', f.URL_VIEW)).json();
  assert.equal(view.completedUnits, FINAL_UNITS_REQUIRED, 'eligibility keeps the archived unit');
});

test('FR-21: unit floor BVA — archiving 9 → 8 → 7 passes, the 7th is refused (409 pool)', async () => {
  const live = await units();
  await dbs.owner`update content_versions set status = 'archived'
                  where status = 'published' and item_id = ${live[0] as string}`;
  assert.equal((await units()).length, 9);
  assert.equal((await archiveRes('unit', live[1] as string)).statusCode, 200);
  assert.equal((await archiveRes('unit', live[2] as string)).statusCode, 200);
  assert.equal((await units()).length, FINAL_UNITS_REQUIRED);
  const res = await archiveRes('unit', live[3] as string);
  assert.deepEqual([res.statusCode, res.json().type], [409, CONTENT_POOL]);
  assert.equal((await units()).length, FINAL_UNITS_REQUIRED);
  const draft = await ed.create('unit');
  assert.equal((await archiveRes('unit', draft.id)).statusCode, 200, 'a draft unit is not counted');
});

test('FR-11: a scenario archived mid-run is graded from the pinned versions; replay 200; new run 404', async () => {
  const [key] = await sc.scenarioKeys(dbs);
  const s = key as sc.ScenarioKey;
  const runId = await sc.play(server, trainee, s, [2]);
  assert.equal((await archiveRes('scenario', s.id)).statusCode, 200);
  const idem = randomUUID();
  const first = await sc.submit(server, trainee, s.id, sc.body(runId, idem));
  assert.equal(first.statusCode, 201, first.body);
  assert.equal(first.json().percent, 100);
  const replay = await sc.submit(server, trainee, s.id, sc.body(runId, idem));
  assert.deepEqual([replay.statusCode, replay.json()], [200, first.json()]);
  assert.equal((await sc.post(server, trainee, sc.urlRuns(s.id), {})).statusCode, 404);
  const other = await sc.submit(server, trainee, randomUUID(), sc.body(runId));
  assert.equal(other.statusCode, 404, 'an unknown scenario stays 404');
});

test('FR-08: a placement question archived during the test → 409 stale, never 422; unknown ids stay 422', async () => {
  const key = await p.answerKey(dbs);
  const sheet = p.sheet(key, () => true);
  assert.equal((await archiveRes('placement_q', (key[0] as p.KeyRow).id)).statusCode, 200);
  const res = await p.submit(server, trainee, { idemKey: randomUUID(), answers: sheet });
  assert.deepEqual([res.statusCode, res.json().type], [409, PLACEMENT_STALE]);
  const bogus = [{ ...sheet[1], questionId: randomUUID() }, ...sheet.slice(1)];
  const bad = await p.submit(server, trainee, { idemKey: randomUUID(), answers: bogus });
  assert.equal(bad.statusCode, 422);
  const fresh = p.sheet(await p.answerKey(dbs), () => true);
  const ok = await p.submit(server, trainee, { idemKey: randomUUID(), answers: fresh });
  assert.equal(ok.statusCode, 201);
});

test('FR-21: parallel publish and reorder of one scope never deadlock into a 500', async () => {
  const unit = await ed.live('unit');
  const drafts = [];
  for (let i = 0; i < 12; i++) drafts.push(await ed.create('phrase', VALID.phrase, unit.id));
  const ids = drafts.map((d) => d.id);
  const order = `${c.urlKind('phrase')}/order`;
  const codes: number[] = [];
  for (let round = 0; round < 4; round++) {
    const calls = drafts
      .slice(round * 3, round * 3 + 3)
      .flatMap((d) => [
        ed.call('POST', c.PUBLISH, { id: d.id, version: 1 }),
        ed.call('PUT', order, { parentId: unit.id, ids: [...ids].reverse() }),
        ed.call('PUT', order, { parentId: unit.id, ids }),
      ]);
    codes.push(...(await Promise.all(calls)).map((r) => r.statusCode));
  }
  assert.ok(
    codes.every((s) => [200, 204, 503].includes(s)),
    codes.join(','),
  );
  assert.equal(codes.filter((s) => s === 503).length, 0, 'the lock order leaves nothing to retry');
});

test('NFR-06: a deadlock or serialization failure is a 503 with Retry-After (never a 500)', async () => {
  const app = await p.buildServer(dbs, clock);
  for (const [i, code] of ['40P01', '40001'].entries()) {
    app.get(`/api/v1/test-retry-${i}`, async () => {
      throw Object.assign(new Error('conflict'), { code });
    });
  }
  for (const i of [0, 1]) {
    const res = await app.inject({ method: 'GET', url: `/api/v1/test-retry-${i}` });
    assert.deepEqual([res.statusCode, res.headers['retry-after']], [503, '1']);
  }
  await app.close();
});

test('FR-21: a new item at the 10,000 position ceiling is clamped, not refused', async () => {
  const unit = await ed.live('unit');
  const ph = await ed.create('phrase', VALID.phrase, unit.id);
  await dbs.owner`update content_items set position = 10000 where id = ${ph.id}`;
  const next = await ed.call('POST', c.urlKind('phrase'), {
    parentId: unit.id,
    body: VALID.phrase,
  });
  assert.deepEqual([next.statusCode, next.json().position], [201, 10000]);
});
