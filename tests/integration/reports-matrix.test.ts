// T-17 / T-18 (FR-15, FR-16, critical): worst case over the interacting inputs — role (manager of
// 2 branches, manager of none, bank admin) × branch parameter (none, own, another of the bank,
// another bank's, malformed) × period (none, 30 days, 366, 367, reversed, half) = 90 cells per
// endpoint, each checked for its status and, when 200, for exactly the expected trainees; the
// number of queries per request (≤ 3, ARCHITECTURE hot path 3); 200 concurrent requests.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import postgres from 'postgres';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';
import * as r from './reports-helpers.ts';

const dbs = h.openDbs();
const statements: string[] = [];
// The app's pool, with every statement it sends recorded.
const counted = postgres(h.appUrl, {
  max: 10,
  debug: (_conn, query) => {
    statements.push(query);
  },
});
let server: FastifyInstance;
let w: r.World;
let other: r.World;
let tokens: Record<'manager2' | 'manager0' | 'admin', string>;
let perBranch: number[];

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  await h.reset(dbs);
  const c = await r.content(dbs);
  server = await a.buildServer({ ...dbs, db: counted });
  w = await r.world(dbs, 3);
  other = await r.world(dbs, 1);
  await r.trainee(dbs, other, other.branches[0] as string);
  perBranch = [2, 3, 4];
  for (const [i, n] of perBranch.entries()) {
    for (let k = 0; k < n; k++) {
      const t = await r.trainee(dbs, w, w.branches[i] as string);
      await r.complete(dbs, w.bank, t, c.units[k] as string, new Date('2026-06-15T09:00:00Z'));
    }
  }
  tokens = {
    manager2: (await r.manager(dbs, w, [w.branches[0] as string, w.branches[1] as string])).token,
    manager0: (await r.manager(dbs, w, [])).token,
    admin: w.adminToken,
  };
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await counted.end();
  await dbs.db.end();
  await dbs.owner.end();
});

type Role = keyof typeof tokens;
type BranchCase = 'none' | 'own' | 'otherInBank' | 'otherBank' | 'malformed';
const BRANCH_CASES: BranchCase[] = ['none', 'own', 'otherInBank', 'otherBank', 'malformed'];
const PERIODS: Array<[string, Record<string, string>, boolean]> = [
  ['none', {}, true],
  ['30 days', { from: '2026-06-01', to: '2026-07-01' }, true],
  ['366 days', { from: '2025-07-01', to: '2026-07-02' }, true],
  ['367 days', { from: '2025-07-01', to: '2026-07-03' }, false],
  ['reversed', { from: '2026-07-01', to: '2026-06-01' }, false],
  ['half', { from: '2026-06-01' }, false],
];

const branchParam = (b: BranchCase) =>
  ({
    none: undefined,
    own: w.branches[0],
    otherInBank: w.branches[2],
    otherBank: other.branches[0],
    malformed: 'x',
  })[b];

/** The expected status and, for 200, the number of trainees in scope. */
function expected(role: Role, b: BranchCase, periodOk: boolean): [number, number] {
  if (!periodOk || b === 'malformed') return [422, 0];
  if (b === 'otherBank') return [404, 0];
  const visible = ({ manager2: [0, 1], manager0: [], admin: [0, 1, 2] } as Record<Role, number[]>)[
    role
  ];
  if (b === 'none') return [200, visible.reduce((s, i) => s + (perBranch[i] ?? 0), 0)];
  const index = b === 'own' ? 0 : 2;
  return visible.includes(index) ? [200, perBranch[index] ?? 0] : [404, 0];
}

test('FR-15/FR-16: worst case — 3 roles × 5 branch params × 6 periods × 2 endpoints = 180 cells', async () => {
  let cells = 0;
  for (const role of Object.keys(tokens) as Role[]) {
    for (const b of BRANCH_CASES) {
      for (const [label, period, periodOk] of PERIODS) {
        const [status, count] = expected(role, b, periodOk);
        const filter = { branch: branchParam(b), ...period };
        const name = `${role} × ${b} × ${label}`;
        const sum = await r.get(server, `${r.SUMMARY}${r.qs(filter)}`, tokens[role]);
        const list = await r.get(
          server,
          `${r.TRAINEES}${r.qs({ ...filter, page_size: 100 })}`,
          tokens[role],
        );
        assert.deepEqual([sum.status, list.status], [status, status], name);
        if (status === 200) {
          assert.equal(sum.body.trainees, count, name);
          assert.equal(list.body.total, count, name);
          assert.equal(list.body.items.length, count, name);
          assert.equal(sum.body.completion === null, count === 0, `${name}: null only when empty`);
        }
        cells += 2;
      }
    }
  }
  assert.equal(cells, 180);
});

test('FR-15/FR-16: at most 3 queries per report request (session lookup excluded: 2 + begin/commit)', async () => {
  for (const url of [r.SUMMARY, `${r.TRAINEES}?sort=completion&dir=desc&q=x`]) {
    for (const token of Object.values(tokens)) {
      statements.length = 0;
      assert.equal((await r.get(server, url, token)).status, 200);
      // Not counted: the session lookup, the transaction frame with its bank setting, and the
      // driver's one-off type lookup on a new connection.
      const data = statements.filter(
        (s) =>
          !/^(begin|commit)$/i.test(s.trim()) &&
          !/set_config\('app\.tenant_id'|auth_session_touch|typelem/.test(s),
      );
      assert.ok(data.length <= 3, `${url}: ${data.length} queries`);
      assert.equal(data.length, 2, `${url}: scope + measures`);
    }
  }
});

test('FR-15/FR-16: stress — 200 concurrent requests (both roles, both endpoints): all 200, same answers', async () => {
  const urls = [
    [r.SUMMARY, tokens.manager2],
    [r.SUMMARY, tokens.admin],
    [`${r.TRAINEES}?page_size=10`, tokens.manager2],
    [`${r.TRAINEES}?sort=average&dir=desc`, tokens.admin],
  ] as const;
  const first = await Promise.all(urls.map(([u, t]) => r.get(server, u, t)));
  const all = await Promise.all(
    Array.from({ length: 200 }, (_, i) => {
      const [u, t] = urls[i % urls.length] as (typeof urls)[number];
      return r.get(server, u, t).then((res) => ({ i: i % urls.length, res }));
    }),
  );
  for (const { i, res } of all) {
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, first[i]?.body);
  }
});
