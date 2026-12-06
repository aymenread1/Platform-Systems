// Gate cycle 2 delta L1: U+0000 in the string inputs that reach PostgreSQL text or jsonb outside
// `textField` — content editor bodies (FR-21, jsonb), certificate revoke reason (FR-20), the user
// search `q` (FR-06, ilike) and the erasure confirmation (FR-23). PostgreSQL cannot hold the byte,
// so without a refusal at the boundary each became a 500. Each case: 4xx (422), never 5xx, and
// nothing stored.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { VALID } from '../unit/content-fixtures.ts';
import * as a from './admin-helpers.ts';
import * as c from './content-helpers.ts';
import * as f from './final-helpers.ts';
import * as h from './helpers.ts';
import * as p from './placement-helpers.ts';

const dbs = h.openDbs();
const clock: p.Clock = { now: a.CLOCK };
let server: FastifyInstance;
let api: f.Api;
let key: Map<string, f.KeyRow>;
let ids: Record<h.UserKey, string>;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  key = await f.answerKey(dbs);
  server = await p.buildServer(dbs, clock);
  api = { server, dbs, clock };
});
beforeEach(async () => {
  clock.now = a.CLOCK;
  await h.reset(dbs);
  await c.restoreContent(dbs);
  ids = await h.seed(dbs);
});
after(async () => {
  await h.reset(dbs);
  await c.restoreContent(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const NUL = '\u0000';
const contentRows = async () =>
  Number((await dbs.owner`select count(*)::int as n from content_versions`)[0]?.n);

test('FR-21 (gate L1): U+0000 in any content body text or key → 422, no version stored', async () => {
  const ed = c.editor(server, await a.seeded(dbs, ids, 'platform'));
  const item = await ed.create('term');
  const before = await contentRows();
  const bodies = [
    ...Object.keys(VALID.term).map((k) => ({ ...VALID.term, [k]: `a${NUL}b` })),
    { ...VALID.term, [`te${NUL}rm`]: 'x' },
    { ...VALID.unit, objectives_ar: `${NUL}` },
  ];
  for (const body of bodies) {
    for (const res of [
      await ed.call('POST', c.urlKind('term'), { parentId: null, body }),
      await ed.call('PUT', c.urlItem('term', item.id), { body }),
    ]) {
      assert.ok(res.statusCode < 500, `${JSON.stringify(body)}: ${res.statusCode}`);
      assert.equal(res.statusCode, 422, JSON.stringify(body));
    }
  }
  assert.equal(await contentRows(), before, 'no draft created or saved');
});

test('FR-20 (gate L1): U+0000 in the revoke reason → 422, the certificate stays valid', async () => {
  const t = await f.trainee(dbs, h.BANK_A, 7);
  await f.takeFinal(api, t, key, 40);
  const [row] = await f.certRows(dbs);
  const admin = { id: ids.admin, bank: h.BANK_A };
  for (const reason of [`${NUL}`, `غش${NUL}`, `${NUL} سبب`]) {
    const res = await f.call(api, admin, 'POST', f.urlRevoke(String(row?.id)), { reason });
    assert.equal(res.statusCode, 422, JSON.stringify(reason));
  }
  const [after] = await f.certRows(dbs);
  assert.deepEqual([after?.revoked_at, after?.revoke_reason], [null, null]);
});

test('FR-06 (gate L1): user search q with U+0000 (raw or %00) → 422, never 5xx', async () => {
  const token = await a.seeded(dbs, ids, 'admin');
  for (const q of ['%00', 'a%00b', encodeURIComponent(`x${NUL}`)]) {
    const res = await a.call(server, 'GET', `/api/v1/admin/users?q=${q}`, token);
    assert.equal(res.statusCode, 422, q);
  }
  const ok = await a.call(server, 'GET', '/api/v1/admin/users?q=a', token);
  assert.equal(ok.statusCode, 200);
});

test('FR-23 (gate L1): erasure confirm with U+0000 → 422, the trainee is not anonymised', async () => {
  const token = await a.seeded(dbs, ids, 'admin');
  const email = h.USERS.trainee.email;
  for (const confirm of [`${email}${NUL}`, `${NUL}${email}`, NUL]) {
    const res = await server.inject({
      method: 'DELETE',
      url: `/api/v1/admin/users/${ids.trainee}`,
      headers: { cookie: `__Host-sid=${token}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ confirm }),
    });
    assert.equal(res.statusCode, 422, JSON.stringify(confirm));
  }
  const [u] = await h.unrestricted(
    dbs,
    ['users'],
    (tx) => tx`select email from users where id = ${ids.trainee}`,
  );
  assert.equal(u?.email, email);
});
