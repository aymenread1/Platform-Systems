// T-17 / FR-15 (critical) property: for any assignment of trainees (active or not) to branches,
// any activity, and any manager → branches mapping, the manager's summary and trainee table equal
// a reference computed in JavaScript from their branches only — nothing from the bank's other
// branches or from another bank (which has activity of its own) ever counts.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';
import * as r from './reports-helpers.ts';

const dbs = h.openDbs();
let server: FastifyInstance;
let c: r.Content;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  c = await r.content(dbs);
  server = await a.buildServer(dbs);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const LEVELS = ['A2', 'B1', 'B2', 'C1'] as const;
const traineeArb = fc.record({
  branch: fc.nat(3),
  active: fc.boolean(),
  done: fc.nat(4),
  sims: fc.array(fc.record({ s: fc.nat(3), score: fc.integer({ min: 0, max: 100 }) }), {
    maxLength: 3,
  }),
  level: fc.option(fc.constantFrom(...LEVELS), { nil: null }),
});
const caseArb = fc.record({
  branches: fc.integer({ min: 1, max: 4 }),
  managed: fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }),
  trainees: fc.array(traineeArb, { maxLength: 8 }),
});
interface Trainee {
  branch: number;
  active: boolean;
  done: number;
  sims: Array<{ s: number; score: number }>;
  level: (typeof LEVELS)[number] | null;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);

/** FR-15 definitions, independently: one trainee's completion and test average. */
function measuresOf(t: Trainee, units: number) {
  const latest = new Map<number, number>();
  for (const x of t.sims) latest.set(x.s, x.score);
  return {
    completion: (t.done * 100) / units,
    average: mean([...Array(t.done).fill(100), ...latest.values()]),
  };
}

function reference(trainees: Trainee[], units: number) {
  const rows = trainees.filter((t) => t.active).map((t) => ({ t, m: measuresOf(t, units) }));
  const before = { A2: 0, B1: 0, B2: 0, C1: 0, none: 0 };
  for (const { t } of rows) before[t.level ?? 'none'] += 1;
  return {
    trainees: rows.length,
    completion: mean(rows.map((x) => x.m.completion)),
    average: mean(rows.flatMap((x) => (x.m.average === null ? [] : [x.m.average]))),
    before,
    laggards: rows.filter((x) => x.m.completion < 50 || (x.m.average ?? 100) < 70).length,
  };
}

async function store(w: r.World, t: Trainee, branch: string): Promise<string> {
  const id = await r.trainee(dbs, w, branch, { active: t.active });
  for (const u of c.units.slice(0, t.done)) await r.complete(dbs, w.bank, id, u);
  for (const [k, x] of t.sims.entries()) {
    const at = new Date(Date.UTC(2026, 5, 1, 9, k));
    await r.sim(dbs, w.bank, id, c.scenarios[x.s] as string, x.score, at);
  }
  if (t.level) await r.placement(dbs, w.bank, id, t.level);
  return id;
}

const close = (got: number | null, want: number | null) =>
  want === null ? got === null : got !== null && Math.abs(got - want) <= 0.05 + 1e-9;

test("FR-15: property — a manager's numbers equal a reference from their branches only", async () => {
  await fc.assert(
    fc.asyncProperty(caseArb, async (k) => {
      await h.reset(dbs);
      const w = await r.world(dbs, k.branches);
      const other = await r.world(dbs, 1);
      await store(
        other,
        { branch: 0, active: true, done: 2, sims: [], level: 'C1' },
        other.branches[0] as string,
      );
      const mine = w.branches.filter((_, i) => k.managed[i]);
      const m = await r.manager(dbs, w, mine);
      const inScope: Trainee[] = [];
      const ids = new Set<string>();
      for (const t of k.trainees) {
        const branch = w.branches[t.branch % k.branches] as string;
        const id = await store(w, t, branch);
        if (!mine.includes(branch)) continue;
        inScope.push(t);
        if (t.active) ids.add(id);
      }
      const want = reference(inScope, c.units.length);
      const got = (await r.get(server, r.SUMMARY, m.token)).body;
      assert.equal(got.trainees, want.trainees);
      assert.ok(
        close(got.completion, want.completion),
        `completion ${got.completion} vs ${want.completion}`,
      );
      assert.ok(close(got.average, want.average), `average ${got.average} vs ${want.average}`);
      assert.deepEqual(got.levels.before, want.before);
      assert.equal(got.laggards.total, want.laggards);
      assert.deepEqual(got.branches.map((b: { id: string }) => b.id).sort(), [...mine].sort());
      const list = (await r.get(server, `${r.TRAINEES}?page_size=100`, m.token)).body;
      assert.deepEqual(new Set(list.items.map((x: { id: string }) => x.id)), ids);
    }),
    { numRuns: 25 },
  );
});
