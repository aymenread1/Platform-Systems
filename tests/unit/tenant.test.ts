import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Sql } from 'postgres';
import { InvalidTenantError, withTenant } from '../../apps/server/src/db/tenant.ts';

// A Sql stand-in that fails the test if the database is ever touched.
const untouchable = new Proxy({} as Sql, {
  get() {
    throw new Error('database must not be reached with an invalid tenant id');
  },
});

// Equivalence classes for the tenant id: valid UUID vs every invalid shape.
const invalid: Array<[string, unknown]> = [
  ['empty', ''],
  ['null', null],
  ['undefined', undefined],
  ['number', 42],
  ['not a uuid', 'not-a-uuid'],
  ['uuid one char short', '123e4567-e89b-42d3-a456-42661417400'],
  ['uuid one char long', '123e4567-e89b-42d3-a456-4266141740000'],
  ['sql injection', "' or 1=1 --"],
  ['uuid plus injection', "123e4567-e89b-42d3-a456-426614174000'; reset role; --"],
  ['arabic text', 'بنك-الرياض'],
  ['emoji', '🏦'],
  ['whitespace around uuid', ' 123e4567-e89b-42d3-a456-426614174000 '],
];

for (const [label, value] of invalid) {
  test(`FR-03: withTenant rejects ${label} before touching the database`, async () => {
    await assert.rejects(
      withTenant(untouchable, value as string, async () => 1),
      InvalidTenantError,
    );
  });
}

test('FR-03: withTenant sets app.tenant_id locally then runs the callback', async () => {
  const id = '123e4567-e89b-42d3-a456-426614174000';
  const calls: unknown[][] = [];
  const tx = Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => {
    calls.push([strings.join('?'), ...values]);
    return Promise.resolve([]);
  }, {});
  const fake = { begin: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } as unknown as Sql;
  const out = await withTenant(fake, id.toUpperCase(), async () => 'done');
  assert.equal(out, 'done');
  assert.deepEqual(calls, [["select set_config('app.tenant_id', ?, true)", id]]);
});
