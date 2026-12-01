// T-25 (FR-15/16/17, NFR-04) critical: 021 pushes the branch scope into every CTE of the report
// (report_rows_scoped) and keeps 015's bank-wide pass (report_rows_bank) for wide scopes;
// report_rows picks one (under a quarter of the bank's active trainees → scoped). Property: for any
// data, any branch subset and any period, the three give exactly the same rows and values. BVA:
// subsets at 24 % / 25 % / 26 % of the trainees (either side of the switch) agree as well.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import fc from 'fast-check';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as h from './helpers.ts';
import * as r from './reports-helpers.ts';

const dbs = h.openDbs();
let c: r.Content;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  c = await r.content(dbs);
});
after(async () => {
  await h.reset(dbs);
  await dbs.db.end();
  await dbs.owner.end();
});

const FNS = ['report_rows', 'report_rows_scoped', 'report_rows_bank'] as const;

/** Each function's rows for the scope and period, as the app role in the bank, by user id. */
async function rowsOf(bank: string, branches: string[], from: Date | null, to: Date | null) {
  return withTenant(dbs.db, bank, async (tx) => {
    const out: string[] = [];
    for (const fn of FNS) {
      const rows = await tx`select * from ${tx(fn)}(${branches}::uuid[], ${from}, ${to})
                            order by user_id`;
      out.push(JSON.stringify(rows));
    }
    return out;
  });
}

const day = (d: number) => new Date(Date.UTC(2026, 0, 1 + d, 9));
const LEVELS = ['A2', 'B1', 'B2', 'C1'] as const;
const traineeArb = fc.record({
  branch: fc.nat(4),
  active: fc.boolean(),
  done: fc.array(fc.nat(360), { maxLength: 3 }),
  quiz: fc.option(fc.record({ correct: fc.nat(3), at: fc.nat(360) }), { nil: null }),
  sims: fc.array(fc.record({ s: fc.nat(3), score: fc.nat(100), at: fc.nat(360) }), {
    maxLength: 2,
  }),
  level: fc.option(fc.constantFrom(...LEVELS), { nil: null }),
  final: fc.option(fc.record({ level: fc.constantFrom(...LEVELS), at: fc.nat(360) }), {
    nil: null,
  }),
});
type Trainee = typeof traineeArb extends fc.Arbitrary<infer T> ? T : never;

async function store(w: r.World, t: Trainee, branch: string): Promise<void> {
  const id = await r.trainee(dbs, w, branch, { active: t.active });
  for (const [i, at] of t.done.entries()) {
    await r.complete(dbs, w.bank, id, c.units[i] as string, day(at));
  }
  if (t.quiz) {
    const unit = c.units[5] as string;
    await r.quiz(dbs, w.bank, id, unit, t.quiz.correct, 3, day(t.quiz.at));
  }
  for (const x of t.sims)
    await r.sim(dbs, w.bank, id, c.scenarios[x.s] as string, x.score, day(x.at));
  if (t.level) await r.placement(dbs, w.bank, id, t.level);
  if (t.final) await r.final(dbs, w.bank, id, t.final.level, day(t.final.at));
}

/** Activity in another bank, which must never count. */
const OTHER: Trainee = {
  branch: 0,
  active: true,
  done: [10, 20],
  quiz: { correct: 1, at: 30 },
  sims: [{ s: 0, score: 40, at: 40 }],
  level: 'C1',
  final: { level: 'B2', at: 50 },
};

const caseArb = fc.record({
  branches: fc.integer({ min: 1, max: 5 }),
  pick: fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
  trainees: fc.array(traineeArb, { maxLength: 10 }),
  period: fc.option(
    fc.tuple(fc.nat(360), fc.nat(60)).map(([a, n]) => [day(a), day(a + n + 1)] as const),
    { nil: null },
  ),
});

test('FR-15/FR-16 property: the scoped report equals the bank-wide one for any data, scope and period', async () => {
  await fc.assert(
    fc.asyncProperty(caseArb, async (k) => {
      await h.reset(dbs);
      const w = await r.world(dbs, k.branches);
      const other = await r.world(dbs, 1);
      await store(other, OTHER, other.branches[0] as string);
      for (const t of k.trainees) await store(w, t, w.branches[t.branch % k.branches] as string);
      const scope = w.branches.filter((_, i) => k.pick[i]);
      const [from, to] = k.period ?? [null, null];
      const [dispatched, scoped, bank] = await rowsOf(w.bank, scope, from, to);
      assert.equal(scoped, bank, 'scoped = bank-wide');
      assert.equal(dispatched, bank, 'report_rows = bank-wide');
    }),
    { numRuns: 30 },
  );
});

/** n of 100 active trainees in branch 1, the rest in branch 2; every third completed unit 1,
 * every second placed, every fifth with a final; branch 2 also has 10 inactive trainees. */
async function hundred(n: number) {
  await h.reset(dbs);
  const w = await r.world(dbs, 2);
  const users = await withTenant(dbs.owner, w.bank, async (tx) => {
    await tx`
      insert into users (tenant_id, email, full_name, role, branch_id, active)
      select ${w.bank}, 'b' || g || '@r.test', 'متدرب ' || g, 'trainee',
             (case when g <= ${n} then ${w.branches[0] as string} else ${w.branches[1] as string} end)::uuid,
             g <= 100
      from generate_series(1, 110) g`;
    return tx`select id from users where role = 'trainee' order by email`;
  });
  for (const [i, u] of users.entries()) {
    const id = String(u.id);
    if (i % 3 === 0) await r.complete(dbs, w.bank, id, c.units[0] as string, day(i));
    if (i % 2 === 0) await r.placement(dbs, w.bank, id, LEVELS[i % 4] as string, day(i));
    if (i % 5 === 0) await r.final(dbs, w.bank, id, LEVELS[(i + 1) % 4] as string, day(i + 1));
  }
  return w;
}

test('FR-15/FR-16 BVA: a scope of 24 % / 25 % / 26 % of the trainees (either side of the switch) gives the same rows', async () => {
  for (const n of [24, 25, 26]) {
    const w = await hundred(n);
    const periods: Array<[Date | null, Date | null]> = [
      [null, null],
      [day(10), day(200)],
    ];
    for (const [from, to] of periods) {
      const [dispatched, scoped, bank] = await rowsOf(w.bank, [w.branches[0] as string], from, to);
      assert.equal(JSON.parse(bank as string).length, n, `${n} rows`);
      assert.equal(scoped, bank, `${n}%: scoped = bank-wide`);
      assert.equal(dispatched, bank, `${n}%: report_rows = bank-wide`);
    }
  }
});
