// T-15/T-16 review (FR-07, PDPL, NFR-06; critical): preview rows (personal data) never outlive
// their hour — GET and commit of an expired preview delete its rows even though the commit
// answers 409; the bounded cross-bank sweep (014) at its limits, leaving committed and live
// previews alone and restoring the caller's bank; the cap of 3 pending previews per bank (the 4th
// expires the oldest); and the parse gate (one per bank, two per process → 503 + Retry-After).
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { IMPORT_EXPIRED, IMPORT_MAX_ROWS } from '@beh/shared';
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

async function preview(bank: a.Bank, rows: m.Row[] = [m.row(BRANCH)]) {
  const res = await m.upload(server, bank.adminToken, 'u.csv', m.csv(rows));
  assert.equal(res.statusCode, 201);
  return res.json() as { id: string };
}
/** Moves a preview's hour so that it ended `ago` ms before the server clock. */
const lapse = (bank: a.Bank, id: string, ago = 0) =>
  withTenant(
    dbs.owner,
    bank.id,
    (tx) => tx`
    update imports set created_at = ${new Date(a.CLOCK - ago - h.HOUR)},
                       expires_at = ${new Date(a.CLOCK - ago)} where id = ${id}`,
  );
const state = async (bank: a.Bank, id: string) => {
  const [r] = await withTenant(
    dbs.owner,
    bank.id,
    (tx) => tx`
    select status, (select count(*)::int from import_rows where import_id = ${id}) as rows
    from imports where id = ${id}`,
  );
  return r;
};

test('FR-07: expired preview — commit answers 409 and GET answers expired; rows deleted either way', async () => {
  const bank = await a.bank(dbs, 10);
  const p = await preview(bank, [m.row(BRANCH), m.row(BRANCH, { role: 'boss' })]);
  await lapse(bank, p.id);
  const res = await a.call(server, 'POST', `${m.URL}/${p.id}/commit`, bank.adminToken);
  assert.deepEqual([res.statusCode, res.json().type], [409, IMPORT_EXPIRED]);
  assert.deepEqual(await state(bank, p.id), { status: 'expired', rows: 0 });

  const q = await preview(bank);
  await lapse(bank, q.id);
  const view = await a.call(server, 'GET', `${m.URL}/${q.id}`, bank.adminToken);
  assert.deepEqual([view.statusCode, view.json().status], [200, 'expired']);
  assert.deepEqual(await state(bank, q.id), { status: 'expired', rows: 0 });
});

test('FR-07: sweep — another bank’s request expires lapsed previews of a bank that never returns', async () => {
  const idle = await a.bank(dbs, 10);
  const busy = await a.bank(dbs, 10);
  const p = await preview(idle);
  await lapse(idle, p.id);
  const q = await preview(busy);
  assert.equal((await a.call(server, 'GET', `${m.URL}/${q.id}`, busy.adminToken)).statusCode, 200);
  assert.deepEqual(await state(idle, p.id), { status: 'expired', rows: 0 });
  assert.deepEqual(await state(busy, q.id), { status: 'pending', rows: 1 });
});

test('FR-07: sweep bounds — limit 1..100 (0 / 101 refused), oldest first, committed and live kept, bank restored', async () => {
  const banks = await Promise.all([a.bank(dbs, 10), a.bank(dbs, 10), a.bank(dbs, 10)]);
  const done = await preview(banks[0] as a.Bank);
  await a.call(server, 'POST', `${m.URL}/${done.id}/commit`, banks[0]?.adminToken);
  const live = await preview(banks[1] as a.Bank);
  const ids: string[] = [];
  for (const b of banks) ids.push((await preview(b)).id);
  // Lapsed only now (owner writes, no request in between to sweep them): bank 0's oldest.
  await lapse(banks[0] as a.Bank, done.id, 10_000);
  for (const [i, b] of banks.entries()) await lapse(b, ids[i] as string, (3 - i) * 1000);
  const sweep = (limit: number) =>
    withTenant(dbs.db, h.BANK_A, async (tx) => {
      const [r] = await tx`select imports_sweep(${new Date(a.CLOCK)}, ${limit}) as n,
                                  current_setting('app.tenant_id') as t`;
      const [after] = await tx`select current_setting('app.tenant_id') as t`;
      return { n: r?.n, t: after?.t };
    });
  for (const bad of [0, 101]) {
    await assert.rejects(sweep(bad), (e: { code?: string }) => e.code === '22023');
  }
  assert.deepEqual(await sweep(2), { n: 2, t: h.BANK_A });
  assert.deepEqual(await state(banks[0] as a.Bank, ids[0] as string), {
    status: 'expired',
    rows: 0,
  });
  assert.deepEqual(await state(banks[2] as a.Bank, ids[2] as string), {
    status: 'pending',
    rows: 1,
  });
  assert.deepEqual(await sweep(100), { n: 1, t: h.BANK_A });
  assert.equal((await state(banks[0] as a.Bank, done.id))?.status, 'committed');
  assert.deepEqual(await state(banks[1] as a.Bank, live.id), { status: 'pending', rows: 1 });
  assert.deepEqual(await sweep(100), { n: 0, t: h.BANK_A });
});

test('FR-07: at most 3 pending previews per bank — the 4th upload expires the oldest', async () => {
  const bank = await a.bank(dbs, 10);
  const other = await a.bank(dbs, 10);
  const mine: string[] = [];
  for (let i = 0; i < 3; i++) mine.push((await preview(bank)).id);
  const theirs = await preview(other);
  for (const id of mine) assert.equal((await state(bank, id))?.status, 'pending');
  mine.push((await preview(bank)).id);
  assert.deepEqual(await state(bank, mine[0] as string), { status: 'expired', rows: 0 });
  for (const id of mine.slice(1)) assert.equal((await state(bank, id))?.status, 'pending');
  assert.equal((await state(other, theirs.id))?.status, 'pending');
  const res = await a.call(server, 'POST', `${m.URL}/${mine[0]}/commit`, bank.adminToken);
  assert.equal(res.json().type, IMPORT_EXPIRED);
  assert.equal(
    (await a.call(server, 'POST', `${m.URL}/${mine[3]}/commit`, bank.adminToken)).statusCode,
    200,
  );
});

const big = () =>
  m.csv(
    Array.from({ length: IMPORT_MAX_ROWS }, (_, i) =>
      m.row(BRANCH, { email: `g${i}-${crypto.randomUUID()}@x.test` }),
    ),
  );

test('NFR-06: parse gate — 2 parallel uploads of one bank → one 201, one 503 with Retry-After', async () => {
  const bank = await a.bank(dbs, 10);
  const [f1, f2] = [big(), big()];
  const res = await Promise.all([f1, f2].map((f) => m.upload(server, bank.adminToken, 'g.csv', f)));
  assert.deepEqual(res.map((r) => r.statusCode).sort(), [201, 503]);
  assert.equal(res.find((r) => r.statusCode === 503)?.headers['retry-after'], '5');
  // Once the first is done the bank may upload again.
  assert.equal(
    (await m.upload(server, bank.adminToken, 'g.csv', m.csv([m.row(BRANCH)]))).statusCode,
    201,
  );
});

test('NFR-06: parse gate — 3 banks at once with 2 slots → at least one 503, the rest 201', async () => {
  const banks = await Promise.all([a.bank(dbs, 10), a.bank(dbs, 10), a.bank(dbs, 10)]);
  const files = banks.map(() => big());
  const res = await Promise.all(
    banks.map((b, i) => m.upload(server, b.adminToken, 'g.csv', files[i] as Buffer)),
  );
  const codes = res.map((r) => r.statusCode);
  assert.ok(codes.includes(503), codes.join());
  assert.ok(
    codes.every((c) => c === 201 || c === 503),
    codes.join(),
  );
  assert.ok(codes.filter((c) => c === 201).length >= 1, codes.join());
});
