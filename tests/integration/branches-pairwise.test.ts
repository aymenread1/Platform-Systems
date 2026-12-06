// FIX-04 / gate D-19 (QUALITY ب, medium: pairwise + decision tables) FR-05:
// - name (1, 2, 120, 121 chars, taken by an active branch, taken by an archived one) × code (none,
//   1, 20, 21 chars, a forbidden character) × the branch archived or not × its managers (0, 1, 2),
//   crossed 3-wise (tests/unit/covering-array.ts; every pair, and every triple, is in some row).
//   Each row edits a fresh branch (PUT) and must give the oracle's answer: 422 for a bad name or
//   code, else 404 when archived, else 409 BRANCH_NAME_TAKEN for a taken name, else 200 with the
//   managers kept;
// - a decision table over the branch state — archived × trainees present × name collision — for
//   the two state-changing actions (rename, archive): 16 rules, each with its own fresh branch.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { BRANCH_NAME_TAKEN } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import { cover3, missingTriples } from '../unit/covering-array.ts';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
const URL = '/api/v1/admin/branches';
let server: FastifyInstance;
let admin: string;
let managers: string[];

before(async () => {
  await h.prepare(dbs);
  server = await a.buildServer(dbs);
});
beforeEach(async () => {
  await h.reset(dbs);
  const ids = await h.seed(dbs);
  admin = await a.seeded(dbs, ids, 'admin');
  const second = await call('POST', '/api/v1/admin/users', a.userBody({ role: 'manager' }));
  assert.equal(second.statusCode, 201);
  managers = [ids.manager, second.json().id];
  const old = await call('POST', URL, { name: 'فرع مؤرشف' });
  assert.equal((await call('POST', `${URL}/${old.json().id}/archive`)).statusCode, 204);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const call = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
  a.call(server, method, url, admin, payload);

const ARABIC = 'ابتثجحخدذرزسشصضطظعغفقكلمنهوي';
/** Two letters unique to `n` (n < 784). */
const tag = (n: number) => `${ARABIC[n % 28]}${ARABIC[Math.floor(n / 28) % 28]}`;

/** A fresh branch of bank A with `m` managers, archived or not. */
async function branchWith(n: number, m: number, archived: boolean): Promise<string> {
  const res = await call('POST', URL, { name: `أصل ${tag(n)}` });
  assert.equal(res.statusCode, 201);
  const id = res.json().id as string;
  const set = await call('PUT', `${URL}/${id}/managers`, { userIds: managers.slice(0, m) });
  assert.equal(set.statusCode, 200);
  if (archived) assert.equal((await call('POST', `${URL}/${id}/archive`)).statusCode, 204);
  return id;
}

const VALUES = {
  name: ['len1', 'len2', 'len120', 'len121', 'taken', 'takenArchived'],
  code: ['none', 'len1', 'len20', 'len21', 'badChar'],
  archived: [false, true],
  managers: [0, 1, 2],
} as const;
type Row = ReturnType<typeof cover3<typeof VALUES>>[number];

function nameOf(kind: Row['name'], n: number): string {
  if (kind === 'taken') return 'الفرع';
  if (kind === 'takenArchived') return 'فرع مؤرشف';
  const len = Number(kind.slice(3));
  return `${tag(n)}${'ف'.repeat(119)}`.slice(0, len);
}

function bodyOf(row: Row, n: number): Record<string, unknown> {
  const code = {
    none: undefined,
    len1: 'C',
    len20: 'C'.repeat(20),
    len21: 'C'.repeat(21),
    badChar: "1'--",
  }[row.code];
  return { name: nameOf(row.name, n), ...(code === undefined ? {} : { code }) };
}

/** The oracle: body checks first, then the branch state, then the uniqueness rule. */
function expected(row: Row): number {
  if (row.name === 'len1' || row.name === 'len121') return 422;
  if (row.code === 'len21' || row.code === 'badChar') return 422;
  if (row.archived) return 404;
  if (row.name === 'taken' || row.name === 'takenArchived') return 409;
  return 200;
}

const rows = cover3(VALUES);

test('FR-05: the table covers every pair and every triple of name × code × archived × managers (asserted)', () => {
  const keys = Object.keys(VALUES) as Array<keyof typeof VALUES>;
  const index = rows.map((r) => keys.map((k) => (VALUES[k] as readonly unknown[]).indexOf(r[k])));
  assert.equal(
    missingTriples(
      index,
      keys.map((k) => VALUES[k].length),
    ),
    0,
  );
  assert.ok(rows.length < 6 * 5 * 2 * 3, `${rows.length} rows, fewer than the 180 of the product`);
});

test('FR-05: pairwise (3-wise) — editing a branch: every row gives the oracle answer, managers kept', async () => {
  const counts: Record<number, number> = {};
  for (const [n, row] of rows.entries()) {
    const id = await branchWith(n, row.managers, row.archived);
    const res = await call('PUT', `${URL}/${id}`, bodyOf(row, n));
    const want = expected(row);
    assert.equal(res.statusCode, want, `row ${n}: ${JSON.stringify(row)} → ${res.body}`);
    counts[want] = (counts[want] ?? 0) + 1;
    if (want === 409) assert.equal(res.json().type, BRANCH_NAME_TAKEN);
    if (want === 200) {
      assert.equal(res.json().name, nameOf(row.name, n));
      assert.equal(res.json().managers.length, row.managers, 'an edit keeps the managers');
    }
  }
  assert.deepEqual(Object.keys(counts).sort(), ['200', '404', '409', '422'], 'every outcome met');
});

/** Trainees of `branch` as stored (active or not). */
async function traineesIn(branch: string): Promise<number> {
  const [r] = await withTenant(
    dbs.owner,
    h.BANK_A,
    (tx) => tx`select count(*)::int as n from users where branch_id = ${branch}`,
  );
  return Number(r?.n);
}

test('FR-05: decision table — archived × trainees present × name collision, for rename and archive', async () => {
  let n = 500;
  let rules = 0;
  for (const archived of [false, true]) {
    for (const trainees of [false, true]) {
      for (const collision of [false, true]) {
        for (const action of ['rename', 'archive'] as const) {
          n++;
          const id = (await call('POST', URL, { name: `قرار ${tag(n)}` })).json().id as string;
          if (trainees) {
            const t = await call('POST', '/api/v1/admin/users', a.userBody({ branchId: id }));
            assert.equal(t.statusCode, 201);
          }
          if (archived) await call('POST', `${URL}/${id}/archive`);
          const res =
            action === 'rename'
              ? await call('PUT', `${URL}/${id}`, { name: collision ? 'الفرع' : `جديد ${tag(n)}` })
              : await call('POST', `${URL}/${id}/archive`);
          const want = archived ? 404 : action === 'archive' ? 204 : collision ? 409 : 200;
          const label = `archived=${archived} trainees=${trainees} collision=${collision} ${action}`;
          assert.equal(res.statusCode, want, `${label} → ${res.body}`);
          // Archiving never removes trainees; they stay in the branch with their data.
          assert.equal(await traineesIn(id), trainees ? 1 : 0, label);
          const listed = (await call('GET', URL))
            .json()
            .items.some((b: { id: string }) => b.id === id);
          assert.equal(listed, !archived && action !== 'archive', `${label}: listed`);
          rules++;
        }
      }
    }
  }
  assert.equal(rules, 16);
});
