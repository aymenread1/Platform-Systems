// T-24 (FR-23, critical): the erasure body (robust BVA on the confirmation length, shapes), the
// export document (strict: no verify token or hash can ride along), the list cap at its
// boundaries (property: never more than cap, the newest kept, flagged iff cut), and the web
// client (URL, method, body, error texts, the confirmation match).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ANONYMIZE_CONFIRM,
  ANONYMIZE_ROLE,
  ANONYMIZED_NAME,
  anonymizeSchema,
  DATA_EXPORT_CAP,
  dataExportSchema,
} from '@beh/shared';
import fc from 'fast-check';
import { capLists } from '../../apps/server/src/modules/data-requests/service.ts';
import type { FetchLike } from '../../apps/web/src/lib/api.ts';
import {
  confirmMatches,
  eraseErrorText,
  eraseUser,
  exportName,
  exportPath,
} from '../../apps/web/src/lib/data-requests.ts';

test('FR-23: confirmation length — robust BVA 0, 1, 2, 253, 254, 255', () => {
  for (const [n, ok] of [
    [0, false],
    [1, true],
    [2, true],
    [253, true],
    [254, true],
    [255, false],
  ] as const) {
    assert.equal(anonymizeSchema.safeParse({ confirm: 'a'.repeat(n) }).success, ok, `length ${n}`);
  }
});

test('FR-23: erasure body shapes — only {confirm: string}', () => {
  for (const body of [
    {},
    null,
    [],
    'x',
    { confirm: 1 },
    { confirm: null },
    { confirm: 'a', x: 1 },
  ]) {
    assert.equal(anonymizeSchema.safeParse(body).success, false, JSON.stringify(body));
  }
  assert.match(ANONYMIZE_ROLE, /^urn:beh:problem:/);
  assert.match(ANONYMIZE_CONFIRM, /^urn:beh:problem:/);
  assert.ok(ANONYMIZED_NAME.length >= 2 && ANONYMIZED_NAME.length <= 100, 'fits users.full_name');
});

test('FR-23: the export document is strict — a verify token or hash field is refused', () => {
  const cert = {
    serial: 'IC-BE-2026-000001',
    program: 'banking-english',
    level: 'B2',
    holderName: 'x',
    issuedAt: '2026-12-01T08:00:00.000Z',
    revokedAt: null,
    revokeReason: null,
  };
  const shape = dataExportSchema.shape.certificate;
  assert.equal(shape.safeParse(cert).success, true);
  for (const extra of ['verifyTokenHash', 'verifyPath', 'token']) {
    assert.equal(shape.safeParse({ ...cert, [extra]: 'x' }).success, false, extra);
  }
  assert.equal(DATA_EXPORT_CAP, 10_000);
});

test('FR-23: capLists — at cap−1, cap and cap+1 rows (oldest first in, newest kept out)', () => {
  for (const [n, cut] of [
    [2, false],
    [3, false],
    [4, true],
  ] as const) {
    const rows = Array.from({ length: n }, (_, i) => i);
    const out = capLists({ a: rows, b: [] }, 3);
    assert.deepEqual(out.truncated, cut ? ['a'] : [], `n=${n}`);
    assert.deepEqual(out.lists.a, cut ? [1, 2, 3] : rows);
    assert.deepEqual(out.lists.b, []);
  }
});

test('FR-23: property — capLists keeps ≤ cap rows, the newest ones, flagged iff cut', () => {
  fc.assert(
    fc.property(
      fc.dictionary(fc.constantFrom('x', 'y', 'z'), fc.array(fc.integer(), { maxLength: 12 })),
      fc.integer({ min: 1, max: 6 }),
      (lists, cap) => {
        const out = capLists(lists, cap);
        for (const [k, rows] of Object.entries(lists)) {
          const kept = out.lists[k] as number[];
          assert.ok(kept.length <= cap);
          assert.deepEqual(kept, rows.slice(Math.max(0, rows.length - cap)));
          assert.equal(out.truncated.includes(k), rows.length > cap);
        }
      },
    ),
  );
});

test('FR-23 web: confirmMatches — exact or other case only; empty never', () => {
  const e = 'Sara@Bank.sa';
  for (const [typed, ok] of [
    ['Sara@Bank.sa', true],
    ['sara@bank.sa', true],
    ['SARA@BANK.SA', true],
    [' sara@bank.sa', false],
    ['sara@bank.s', false],
    ['', false],
    ['حذف', false],
  ] as const) {
    assert.equal(confirmMatches(typed, e), ok, typed);
  }
  assert.equal(confirmMatches('', ''), false);
});

test('FR-23 web: eraseUser — DELETE with {confirm}; 204 ok; errors classified', async () => {
  const calls: Array<[string, RequestInit]> = [];
  const fake =
    (status: number, body?: unknown): FetchLike =>
    async (url, init) => {
      calls.push([url, init]);
      return new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers: body === undefined ? {} : { 'content-type': 'application/problem+json' },
      });
    };
  const id = '00000000-0000-4000-8000-000000000001';
  assert.deepEqual(await eraseUser(id, 'a@b.sa', fake(204)), { ok: true, value: null });
  assert.equal(calls[0]?.[0], `/api/v1/admin/users/${id}`);
  assert.equal(calls[0]?.[1].method, 'DELETE');
  assert.equal(calls[0]?.[1].body, JSON.stringify({ confirm: 'a@b.sa' }));
  const role = await eraseUser(id, 'x', fake(409, { type: ANONYMIZE_ROLE }));
  assert.deepEqual(role, { ok: false, error: { kind: 'conflict', type: ANONYMIZE_ROLE } });
  const texts = new Set<string>();
  for (const [status, type] of [
    [422, ANONYMIZE_CONFIRM],
    [404, undefined],
    [409, ANONYMIZE_ROLE],
    [403, undefined],
    [500, undefined],
  ] as const) {
    const res = await eraseUser(id, 'x', fake(status, { type: type ?? 'about:blank' }));
    assert.equal(res.ok, false);
    if (!res.ok) texts.add(eraseErrorText(res.error));
  }
  assert.equal(texts.size, 5, 'each refusal has its own message');
  assert.equal(exportPath('a/b'), '/admin/users/a%2Fb/data-export');
  assert.equal(exportName(id), `data-export-${id}.json`);
});
