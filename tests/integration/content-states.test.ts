// T-23 / FR-21 (critical): the decision table item state × editor operation, its worst case with
// the role (state × operation × role = 5 × 6 × 7 = 210 cells), and concurrency on one item.
//
// States: draft (v1 draft) · published (v1) · published+draft (v1 published, v2 draft) ·
// archived (published then archived) · archived draft (never published, archived).
// Operations: get · save · publish the latest version · delete · archive · reorder the siblings.
// Roles: none · trainee · manager · bank_admin (bank A) · bank_admin (bank B) · disabled bank's
// user · platform_admin. Only platform_admin reaches the table; every other role gets 401/403 and
// nothing changes. After every cell: at most one published and one draft version per item.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { CONTENT_STATE } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { VALID } from '../unit/content-fixtures.ts';
import * as a from './admin-helpers.ts';
import * as c from './content-helpers.ts';
import * as h from './helpers.ts';
import * as s from './stress-helpers.ts';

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

const STATES = ['draft', 'published', 'published+draft', 'archived', 'archived draft'] as const;
type State = (typeof STATES)[number];
const OPS = ['get', 'save', 'publish', 'delete', 'archive', 'reorder'] as const;
type Op = (typeof OPS)[number];

const EDITED = { ...VALID.term, term: 'SWIFT' };

/** A term in `state`; returns its id and latest version. */
async function termIn(state: State): Promise<{ id: string; latest: number }> {
  const d = await ed.create('term');
  if (state === 'archived draft') await ed.archive('term', d.id);
  if (state === 'draft' || state === 'archived draft') return { id: d.id, latest: 1 };
  await ed.publish(d.id, 1);
  if (state === 'archived') await ed.archive('term', d.id);
  if (state !== 'published+draft') return { id: d.id, latest: 1 };
  await ed.save('term', d.id, EDITED);
  return { id: d.id, latest: 2 };
}

const LIVE: ReadonlySet<State> = new Set(['draft', 'published', 'published+draft']);
const HAS_DRAFT: ReadonlySet<State> = new Set(['draft', 'published+draft']);

/** The decision table: the status platform_admin gets. */
function expected(state: State, op: Op): number {
  switch (op) {
    case 'get':
      return 200;
    case 'reorder':
      return 204;
    case 'save':
    case 'archive':
      return LIVE.has(state) ? 200 : 409;
    case 'publish':
      return HAS_DRAFT.has(state) ? 200 : 409;
    case 'delete':
      return HAS_DRAFT.has(state) ? 204 : 409;
  }
}

async function run(op: Op, item: { id: string; latest: number }, token?: string) {
  const url = c.urlItem('term', item.id);
  const call = (m: c.Method, u: string, p?: unknown) => c.call(server, m, u, token, p);
  switch (op) {
    case 'get':
      return call('GET', url);
    case 'save':
      return call('PUT', url, { body: EDITED });
    case 'publish':
      return call('POST', c.PUBLISH, { id: item.id, version: item.latest });
    case 'delete':
      return call('DELETE', url);
    case 'archive':
      return call('POST', `${url}/archive`);
    case 'reorder': {
      const all = await ed.call('GET', `${c.urlKind('term')}?limit=100`);
      const terms = all.json().items.map((i: { id: string }) => i.id);
      return call('PUT', `${c.urlKind('term')}/order`, { parentId: null, ids: terms.reverse() });
    }
  }
}

/** At most one published and one draft version, numbered 1..n. */
async function invariant(id: string, label: string) {
  const v = await c.storedVersions(dbs, id);
  const count = (s: string) => v.filter((x) => x.status === s).length;
  assert.ok(count('published') <= 1 && count('draft') <= 1, label);
  assert.deepEqual(
    v.map((x) => x.version),
    v.map((_, i) => i + 1),
    label,
  );
}

test('FR-21: decision table — 5 states × 6 operations for platform_admin (30 rules)', async () => {
  let rules = 0;
  for (const state of STATES) {
    for (const op of OPS) {
      const item = await termIn(state);
      const res = await run(op, item, await tokenOf('platform'));
      const want = expected(state, op);
      assert.equal(res.statusCode, want, `${state} × ${op}: ${res.body}`);
      if (want === 409) assert.equal(res.json().type, CONTENT_STATE, `${state} × ${op}`);
      if (op !== 'delete' || state !== 'draft') await invariant(item.id, `${state} × ${op}`);
      rules++;
    }
  }
  assert.equal(rules, 30);
});

const tokens = new Map<string, string>();
async function tokenOf(key: h.UserKey): Promise<string> {
  const k = `${key}:${ids[key]}`;
  if (!tokens.has(k)) tokens.set(k, await a.seeded(dbs, ids, key));
  return tokens.get(k) as string;
}

test('FR-21: worst case state × operation × role — only platform_admin acts (210 cells)', async () => {
  const ROLES = ['none', 'trainee', 'manager', 'admin', 'adminB', 'inOffBank', 'platform'] as const;
  const items = new Map<State, { id: string; latest: number }>();
  for (const state of STATES) items.set(state, await termIn(state));
  const before = new Map<string, unknown>();
  for (const [, item] of items) before.set(item.id, await c.storedVersions(dbs, item.id));
  let cells = 0;
  for (const role of ROLES) {
    for (const state of STATES) {
      for (const op of OPS) {
        cells++;
        if (role === 'platform') continue; // the table above, on fresh items
        const token = role === 'none' ? undefined : await tokenOf(role);
        const res = await run(op, items.get(state) as { id: string; latest: number }, token);
        const want = role === 'none' || role === 'inOffBank' ? 401 : 403;
        assert.equal(res.statusCode, want, `${role} × ${state} × ${op}`);
      }
    }
  }
  for (const [, item] of items) {
    assert.deepEqual(await c.storedVersions(dbs, item.id), before.get(item.id), 'nothing changed');
  }
  assert.equal(cells, 210);
  assert.equal((await c.auditRows(dbs)).filter((r) => r.actor_id !== ids.platform).length, 0);
});

test('FR-21: 10 parallel publishes of one draft → exactly one 200, nine 409, one published', async () => {
  const d = await ed.create('term');
  const res = await Promise.all(
    Array.from({ length: 10 }, () => ed.call('POST', c.PUBLISH, { id: d.id, version: 1 })),
  );
  const codes = res.map((r) => r.statusCode).sort();
  assert.deepEqual(codes, [200, ...Array(9).fill(409)]);
  await invariant(d.id, 'parallel publish');
  assert.equal((await c.auditRows(dbs)).filter((r) => r.action === 'content.publish').length, 1);
});

test('FR-21: 10 parallel edits of a published item → one draft n+1; then 10 parallel publish chains stay consistent', async () => {
  const d = await ed.live('term');
  const saves = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      ed.call('PUT', c.urlItem('term', d.id), { body: { ...VALID.term, term: `T${i}` } }),
    ),
  );
  assert.deepEqual(new Set(saves.map((r) => r.statusCode)), new Set([200]));
  assert.deepEqual(
    (await c.storedVersions(dbs, d.id)).map((v) => [v.version, v.status]),
    [
      [1, 'published'],
      [2, 'draft'],
    ],
  );
  await Promise.all(
    Array.from({ length: 10 }, async (_, i) => {
      const s = await ed.call('PUT', c.urlItem('term', d.id), {
        body: { ...VALID.term, term: `U${i}` },
      });
      if (s.statusCode !== 200) return;
      await ed.call('POST', c.PUBLISH, { id: d.id, version: s.json().version });
    }),
  );
  await invariant(d.id, 'parallel chains');
  const pub = (await c.storedVersions(dbs, d.id)).filter((v) => v.status === 'published');
  assert.equal(pub.length, 1);
});

// FIX-04 / gate D-21: the publish and edit races at 200 requests at once (stress-helpers.ts).
test('FR-21: stress — 200 parallel publishes of one draft → exactly one 200, 199 × 409, one published', async () => {
  const d = await ed.create('term');
  const res = await s.burst(s.STRESS, () =>
    s.served(() => ed.call('POST', c.PUBLISH, { id: d.id, version: 1 })),
  );
  assert.deepEqual(s.tally(res), { 200: 1, 409: 199 });
  await invariant(d.id, 'stress publish');
  assert.equal((await c.auditRows(dbs)).filter((r) => r.action === 'content.publish').length, 1);
});

test('FR-21: stress — 200 parallel edits of a published item → all 200, one draft n+1, the published version untouched', async () => {
  const d = await ed.live('term');
  const saves = await s.burst(s.STRESS, (i) =>
    s.served(() =>
      ed.call('PUT', c.urlItem('term', d.id), { body: { ...VALID.term, term: `S${i}` } }),
    ),
  );
  assert.deepEqual(s.tally(saves), { 200: 200 });
  assert.deepEqual(
    (await c.storedVersions(dbs, d.id)).map((v) => [v.version, v.status]),
    [
      [1, 'published'],
      [2, 'draft'],
    ],
  );
  await invariant(d.id, 'stress edits');
});
