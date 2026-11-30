// T-16 / FR-07 (critical): concurrency, the all-or-nothing property and stress.
// - 2, 5 and 10 parallel commits of one preview → exactly one applies, all answer the same result;
// - two previews competing for the last seats, or for the same addresses → one applies, the other
//   is refused whole;
// - fast-check: for random files and seat limits, a commit creates every valid row or none;
// - stress (NFR-04): a 5,000-row preview and its commit each in < 10 s, in a bank that already
//   has 2,000 trainees (the seat check stays one count per statement, not per row).
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { IMPORT_MAX_ROWS, IMPORT_STALE, SEATS_FULL } from '@beh/shared';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';
import * as m from './import-helpers.ts';

const dbs = h.openDbs();
let server: FastifyInstance;

before(async () => {
  await h.prepare(dbs);
  server = await a.buildServer(dbs);
});
beforeEach(() => h.reset(dbs));
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const BRANCH = 'الرئيسي';

async function preview(bank: a.Bank, rows: m.Row[]) {
  const res = await m.upload(server, bank.adminToken, 'u.csv', m.csv(rows));
  assert.equal(res.statusCode, 201);
  return res.json() as { id: string; valid: number; invalid: number };
}
const commit = (bank: a.Bank, id: string) =>
  a.call(server, 'POST', `${m.URL}/${id}/commit`, bank.adminToken);

test('FR-07: concurrency — 2, 5 and 10 parallel commits of one preview → applied once', async () => {
  for (const n of [2, 5, 10]) {
    const bank = await a.bank(dbs, 50);
    const p = await preview(bank, [m.row(BRANCH), m.row('فرع جديد'), m.row(BRANCH)]);
    const results = await Promise.all(Array.from({ length: n }, () => commit(bank, p.id)));
    assert.deepEqual(new Set(results.map((r) => r.statusCode)), new Set([200]), `${n}`);
    assert.equal(new Set(results.map((r) => r.body)).size, 1);
    assert.equal(await a.activeTrainees(dbs, bank.id), 3);
    assert.equal(await m.countIn(dbs, bank.id, 'branches'), 2);
  }
  assert.equal((await a.auditRows(dbs, 'import.commit')).length, 3);
});

test('FR-07: concurrency — two previews for the last seats → one applies, the other nothing', async () => {
  const bank = await a.bank(dbs, 5, 1);
  const p1 = await preview(bank, [m.row(BRANCH), m.row(BRANCH), m.row(BRANCH)]);
  const p2 = await preview(bank, [m.row(BRANCH), m.row(BRANCH), m.row(BRANCH)]);
  const [r1, r2] = await Promise.all([commit(bank, p1.id), commit(bank, p2.id)]);
  assert.deepEqual([r1.statusCode, r2.statusCode].sort(), [200, 409]);
  assert.equal([r1, r2].find((r) => r.statusCode === 409)?.json().type, SEATS_FULL);
  assert.equal(await a.activeTrainees(dbs, bank.id), 4);
});

test('FR-07: concurrency — two previews with the same addresses → one applies, the other stale', async () => {
  const bank = await a.bank(dbs, 20);
  const rows = [m.row(BRANCH), m.row(BRANCH)];
  const p1 = await preview(bank, rows);
  const p2 = await preview(bank, [...rows, m.row(BRANCH)]);
  const [r1, r2] = await Promise.all([commit(bank, p1.id), commit(bank, p2.id)]);
  assert.deepEqual([r1.statusCode, r2.statusCode].sort(), [200, 409]);
  assert.equal([r1, r2].find((r) => r.statusCode === 409)?.json().type, IMPORT_STALE);
  const n = await a.activeTrainees(dbs, bank.id);
  assert.ok(n === 2 || n === 3, `${n}`);
});

const cell = fc.constantFrom('trainee', 'trainee', 'manager', 'boss', 'platform_admin');

test('FR-07: property — a commit creates every valid row or none (fast-check, 25 runs)', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.tuple(cell, fc.boolean(), fc.integer({ min: 0, max: 3 })), {
        minLength: 1,
        maxLength: 12,
      }),
      fc.integer({ min: 1, max: 10 }),
      async (spec, seats) => {
        const bank = await a.bank(dbs, seats);
        const rows = spec.map(([role, branch, dup]) =>
          m.row(branch ? BRANCH : '', { role, email: dup === 0 ? 'same@imp.test' : undefined }),
        );
        for (const r of rows) r.email ??= `${crypto.randomUUID()}@imp.test`;
        const p = await preview(bank, rows);
        const before = await m.countIn(dbs, bank.id, 'users');
        const res = await commit(bank, p.id);
        const after = await m.countIn(dbs, bank.id, 'users');
        if (res.statusCode === 200) assert.equal(after - before, p.valid);
        else assert.equal(after, before, `status ${res.statusCode}`);
        assert.ok([200, 409].includes(res.statusCode), `${res.statusCode}`);
      },
    ),
    { numRuns: 25 },
  );
});

test('NFR-04: stress — 5,000-row preview and commit each < 10 s (bank with 2,000 trainees)', async (t) => {
  const bank = await a.bank(dbs, 10_000);
  await withTenant(
    dbs.owner,
    bank.id,
    (tx) => tx`
    insert into users (tenant_id, email, full_name, role, branch_id)
    select ${bank.id}::uuid, 'pre' || g || '-' || ${bank.id} || '@x.test', 'متدرب', 'trainee',
           ${bank.branch}::uuid
    from generate_series(1, 2000) g`,
  );
  const rows = Array.from({ length: IMPORT_MAX_ROWS }, (_, i) =>
    m.row(`فرع ${i % 50}`, { email: `s${i}@stress.test` }),
  );
  let t0 = performance.now();
  const p = await preview(bank, rows);
  const upMs = performance.now() - t0;
  assert.equal(p.valid, IMPORT_MAX_ROWS);
  t0 = performance.now();
  const res = await commit(bank, p.id);
  const commitMs = performance.now() - t0;
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().result, { created: IMPORT_MAX_ROWS, branches: 50 });
  t.diagnostic(`preview ${upMs.toFixed(0)} ms, commit ${commitMs.toFixed(0)} ms`);
  assert.ok(upMs < 10_000, `preview ${upMs} ms`);
  assert.ok(commitMs < 10_000, `commit ${commitMs} ms`);
  assert.equal(await a.activeTrainees(dbs, bank.id), 2000 + IMPORT_MAX_ROWS);
});
