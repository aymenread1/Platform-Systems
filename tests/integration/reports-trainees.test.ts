// T-18 / FR-16 (critical): the trainee table. Robust BVA on page_size (9/10/11/99/100/101) and
// page (0/1/1000/1001), the period (span 365/366/367, from > to, half a period, impossible
// dates); search in name, email and employee number with LIKE characters taken literally;
// every whitelisted sort in both directions with empty values last; injection in sort, dir and
// search → 422 or a literal no-match (tables intact); a manager sees only their branches.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { REPORT_SORTS } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';
import * as r from './reports-helpers.ts';

const dbs = h.openDbs();
let server: FastifyInstance;
let c: r.Content;
let w: r.World;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  c = await r.content(dbs);
  server = await a.buildServer(dbs);
});
beforeEach(async () => {
  await h.reset(dbs);
  w = await r.world(dbs, 2);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const list = (params: Record<string, string | number | undefined>, token = w.adminToken) =>
  r.get(server, `${r.TRAINEES}${r.qs(params)}`, token);
const names = (body: { items: Array<{ fullName: string }> }) => body.items.map((x) => x.fullName);

async function many(n: number) {
  for (let i = 0; i < n; i++) {
    await r.trainee(dbs, w, w.branches[i % 2] as string, {
      name: `م ${String(i).padStart(2, '0')}`,
    });
  }
}

test('FR-16: robust BVA — page_size 9/10/11/99/100/101 and page 0/1/1000/1001', async () => {
  await many(25);
  for (const [size, status] of [
    [9, 422],
    [10, 200],
    [11, 200],
    [99, 200],
    [100, 200],
    [101, 422],
  ] as const) {
    const res = await list({ page_size: size });
    assert.equal(res.status, status, `page_size ${size}`);
    if (status === 200) assert.equal(res.body.items.length, Math.min(size, 25));
  }
  for (const [page, status] of [
    [0, 422],
    [1, 200],
    [1000, 200],
    [1001, 422],
  ] as const) {
    assert.equal((await list({ page })).status, status, `page ${page}`);
  }
  for (const bad of ['', '01', '1.5', '-1', '1e1', ' 10']) {
    assert.equal((await list({ page_size: bad })).status, 422, `page_size "${bad}"`);
  }
});

test('FR-16: paging — 25 trainees by 10: 10, 10, 5, then an empty page with the total', async () => {
  await many(25);
  const seen: string[] = [];
  for (const [page, count] of [
    [1, 10],
    [2, 10],
    [3, 5],
    [4, 0],
  ] as const) {
    const res = await list({ page, page_size: 10 });
    assert.deepEqual([res.body.total, res.body.page, res.body.pageSize], [25, page, 10]);
    assert.equal(res.body.items.length, count);
    seen.push(...names(res.body));
  }
  assert.deepEqual(
    seen,
    Array.from({ length: 25 }, (_, i) => `م ${String(i).padStart(2, '0')}`),
  );
});

test('FR-16: robust BVA — period span 365/366/367 days, from > to, half a period, bad dates', async () => {
  const cases: Array<[Record<string, string>, number]> = [
    [{ from: '2025-01-01', to: '2026-01-01' }, 200],
    [{ from: '2025-01-01', to: '2026-01-02' }, 200],
    [{ from: '2025-01-01', to: '2026-01-03' }, 422],
    [{ from: '2024-01-01', to: '2024-12-31' }, 200],
    [{ from: '2026-03-02', to: '2026-03-01' }, 422],
    [{ from: '2026-03-01', to: '2026-03-01' }, 200],
    [{ from: '2026-03-01' }, 422],
    [{ to: '2026-03-01' }, 422],
    [{ from: '2026-02-30', to: '2026-03-01' }, 422],
    [{ from: '2026-3-1', to: '2026-03-02' }, 422],
    [{ from: '2026-03-01T00:00', to: '2026-03-02' }, 422],
  ];
  for (const [params, status] of cases) {
    for (const url of [r.SUMMARY, r.TRAINEES]) {
      const res = await r.get(server, `${url}${r.qs(params)}`, w.adminToken);
      assert.equal(res.status, status, `${url} ${JSON.stringify(params)}`);
    }
  }
});

test('FR-16: search — name, email, employee number; case-insensitive; % and _ literal', async () => {
  await r.trainee(dbs, w, w.branches[0] as string, {
    name: 'سارة أحمد',
    email: 'sara@bank.test',
    employeeNo: 'E-100',
  });
  await r.trainee(dbs, w, w.branches[1] as string, {
    name: 'Omar 100%',
    email: 'omar_x@bank.test',
  });
  await r.trainee(dbs, w, w.branches[1] as string, {
    name: 'Ali',
    email: 'ali@bank.test',
    employeeNo: 'E-200',
  });
  const cases: Array<[string, string[]]> = [
    ['سارة', ['سارة أحمد']],
    ['SARA@', ['سارة أحمد']],
    ['e-200', ['Ali']],
    ['100', ['Omar 100%', 'سارة أحمد']],
    ['100%', ['Omar 100%']],
    ['%', ['Omar 100%']],
    ['_x', ['Omar 100%']],
    ['_', ['Omar 100%']],
    ['  ali  ', ['Ali']],
    ['nobody', []],
  ];
  for (const [q, expected] of cases) {
    const res = await list({ q });
    assert.equal(res.status, 200, q);
    assert.deepEqual(names(res.body), expected, q);
    assert.equal(res.body.total, expected.length, q);
  }
});

test('FR-16: injection — sort/dir outside the whitelist → 422; SQL in search is a literal no-match', async () => {
  await many(3);
  for (const params of [
    { sort: 'full_name' },
    { sort: 'name;drop table users' },
    { sort: 'name desc' },
    { sort: '1' },
    { sort: 'NAME' },
    { dir: 'desc;--' },
    { dir: 'DESC' },
    { q: 'a\u0000b' },
    { q: 'line\nbreak' },
    { q: 'x'.repeat(101) },
    { extra: '1' },
  ]) {
    assert.equal((await list(params)).status, 422, JSON.stringify(params));
  }
  assert.equal((await list({ q: 'x'.repeat(100) })).status, 200);
  const dup = await r.get(server, `${r.TRAINEES}?sort=name&sort=branch`, w.adminToken);
  assert.equal(dup.status, 422);
  for (const q of ["' or 1=1 --", "'); drop table users; --", '" or ""="', '\\']) {
    const res = await list({ q });
    assert.deepEqual([res.status, res.body.total], [200, 0], q);
  }
  assert.equal((await list({})).body.total, 3, 'tables intact');
});

test('FR-16: every whitelisted sort, both directions; empty values last; ties by name', async () => {
  const [b1, b2] = w.branches as [string, string];
  const t = [
    await r.trainee(dbs, w, b2, { name: 'أحمد' }),
    await r.trainee(dbs, w, b1, { name: 'باسم' }),
    await r.trainee(dbs, w, b1, { name: 'تامر' }),
  ] as const;
  for (const u of c.units.slice(0, 3)) await r.complete(dbs, w.bank, t[0], u);
  await r.complete(dbs, w.bank, t[1], c.units[0] as string);
  await r.sim(dbs, w.bank, t[1], c.scenarios[0] as string, 20);
  await r.placement(dbs, w.bank, t[0], 'B2');
  await r.placement(dbs, w.bank, t[2], 'A2');
  await r.final(dbs, w.bank, t[1], 'C1');
  const expected: Record<string, [string[], string[]]> = {
    name: [
      ['أحمد', 'باسم', 'تامر'],
      ['تامر', 'باسم', 'أحمد'],
    ],
    branch: [
      ['باسم', 'تامر', 'أحمد'],
      ['أحمد', 'باسم', 'تامر'],
    ],
    completion: [
      ['تامر', 'باسم', 'أحمد'],
      ['أحمد', 'باسم', 'تامر'],
    ],
    average: [
      ['باسم', 'أحمد', 'تامر'],
      ['أحمد', 'باسم', 'تامر'],
    ],
    before: [
      ['تامر', 'أحمد', 'باسم'],
      ['أحمد', 'تامر', 'باسم'],
    ],
    after: [
      ['باسم', 'أحمد', 'تامر'],
      ['باسم', 'أحمد', 'تامر'],
    ],
  };
  for (const sort of REPORT_SORTS) {
    for (const [i, dir] of (['asc', 'desc'] as const).entries()) {
      const res = await list({ sort, dir });
      assert.deepEqual(names(res.body), expected[sort]?.[i], `${sort} ${dir}`);
    }
  }
  const row = (await list({ q: 'أحمد' })).body.items[0];
  assert.deepEqual(
    { ...row, id: undefined, email: undefined },
    {
      id: undefined,
      email: undefined,
      fullName: 'أحمد',
      branchName: 'فرع 2',
      employeeNo: null,
      completion: 30,
      average: 100,
      before: 'B2',
      after: null,
      lowCompletion: true,
      lowAverage: false,
    },
  );
});

test('FR-16: a manager gets the table of their own branches only, and can narrow to one', async () => {
  const third = await r.world(dbs, 1);
  await r.trainee(dbs, third, third.branches[0] as string, { name: 'بنك آخر' });
  await many(6);
  const m = await r.manager(dbs, w, [w.branches[0] as string]);
  const own = await list({ page_size: 100 }, m.token);
  assert.equal(own.body.total, 3);
  assert.ok(names(own.body).every((n) => ['م 00', 'م 02', 'م 04'].includes(n)));
  assert.equal((await list({ branch: w.branches[1] }, m.token)).status, 404);
  assert.equal((await list({ page_size: 100 })).body.total, 6, 'the bank admin: whole bank');
  assert.equal((await list({ branch: w.branches[1] })).body.total, 3);
});
