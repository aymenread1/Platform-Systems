// T-24 (FR-23, critical): idempotency and concurrency of the erasure. A repeat → 404 and no second
// audit row; 2, 5 and 10 parallel DELETEs → exactly one 204, the rest 404, one anonymisation and
// one audit row; exports racing an erasure see the whole person or nobody (never a mix); parallel
// erasures of different trainees of a full bank all succeed and free every seat.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { ANONYMIZED_NAME, dataExportSchema } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import * as a from './admin-helpers.ts';
import * as d from './data-helpers.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
let server: FastifyInstance;
let ids: Record<h.UserKey, string>;
let adminToken: string;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  server = await a.buildServer(dbs);
});
beforeEach(async () => {
  await h.reset(dbs);
  ids = await h.seed(dbs);
  adminToken = await a.seeded(dbs, ids, 'admin');
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const codes = (rs: Array<{ statusCode: number }>) => rs.map((r) => r.statusCode).sort();

test('FR-23: idempotency — a second DELETE → 404, nothing changes, one audit row', async () => {
  const p = await d.fullTrainee(dbs, h.BANK_A, ids.admin);
  assert.equal((await d.erase(server, p.id, adminToken, p.email)).statusCode, 204);
  const rows = await d.userRows(dbs, p.id);
  for (const confirm of [p.email, `deleted-${p.id}@invalid`]) {
    assert.equal((await d.erase(server, p.id, adminToken, confirm)).statusCode, 404, confirm);
  }
  assert.deepEqual(await d.userRows(dbs, p.id), rows);
  assert.equal((await a.auditRows(dbs, 'data.erase')).length, 1);
});

for (const n of [2, 5, 10]) {
  test(`FR-23: concurrency — ${n} parallel DELETEs of one trainee → one 204, ${n - 1} × 404`, async () => {
    const p = await d.fullTrainee(dbs, h.BANK_A, ids.admin);
    const results = await Promise.all(
      Array.from({ length: n }, () => d.erase(server, p.id, adminToken, p.email)),
    );
    assert.deepEqual(codes(results), [204, ...Array(n - 1).fill(404)]);
    assert.equal((await a.auditRows(dbs, 'data.erase')).length, 1);
    const [u] = await h.unrestricted(
      dbs,
      ['users'],
      (tx) => tx`select full_name, anonymized_at from users where id = ${p.id}`,
    );
    assert.equal(u?.full_name, ANONYMIZED_NAME);
  });
}

test('FR-23: concurrency — exports racing an erasure get the whole person or a 404, never a mix', async () => {
  const p = await d.fullTrainee(dbs, h.BANK_A, ids.admin);
  const exports = Array.from({ length: 6 }, () =>
    d.call(server, 'GET', d.urlExport(p.id), adminToken),
  );
  const [del, ...outs] = await Promise.all([
    d.erase(server, p.id, adminToken, p.email),
    ...exports,
  ]);
  assert.equal(del?.statusCode, 204);
  for (const res of outs) {
    if (res.statusCode === 404) continue;
    assert.equal(res.statusCode, 200);
    const x = dataExportSchema.parse(JSON.parse(res.body));
    assert.deepEqual([x.subject.email, x.subject.fullName], [p.email, p.name]);
    assert.equal(x.vocabBoxes.length, 1, 'erased rows are all there or the export is refused');
    assert.equal(x.sessions.length, 1);
  }
});

test('FR-23 / FR-06: 8 parallel erasures of different trainees of a full bank → all 204, 8 seats freed', async () => {
  const bank = await a.bank(dbs, 8);
  const people: d.Person[] = [];
  for (let i = 0; i < 8; i++) people.push(await d.fullTrainee(dbs, bank.id, bank.admin));
  assert.equal(await a.activeTrainees(dbs, bank.id), 8);
  const results = await Promise.all(
    people.map((p) => d.erase(server, p.id, bank.adminToken, p.email)),
  );
  assert.deepEqual(codes(results), Array(8).fill(204));
  assert.equal(await a.activeTrainees(dbs, bank.id), 0);
  assert.equal((await a.auditRows(dbs, 'data.erase')).length, 8);
});
