// FIX-11 (FR-22 UI): the audit log client — query string (equivalence classes of each filter and
// the cursor), the request against a fake fetch (URL, a malformed answer → server, 403 passed on),
// keyset paging (first / older / newer at their boundaries), bank labels and times in both
// interface languages.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { FetchLike } from '../../apps/web/src/lib/api.ts';
import * as a from '../../apps/web/src/lib/audit.ts';
import { type LocaleEnv, setLocale } from '../../apps/web/src/lib/i18n.ts';

const noStorage: LocaleEnv = { storage: () => undefined, root: () => undefined };
after(() => setLocale('ar', noStorage));

const BANK = '00000000-0000-4000-8000-000000000001';

const QUERIES: Array<[string, a.AuditFilter, string | null, string]> = [
  ['first page, no filter', a.FIRST_AUDIT, null, 'limit=50'],
  ['older page', a.FIRST_AUDIT, '123', 'before=123&limit=50'],
  ['bank only', { ...a.FIRST_AUDIT, tenant: BANK }, null, `limit=50&tenant=${BANK}`],
  ['action only', { ...a.FIRST_AUDIT, action: 'user.create' }, null, 'limit=50&action=user.create'],
  [
    'everything',
    { tenant: BANK, action: 'auth.login.failure', limit: 25 },
    '9',
    `before=9&limit=25&tenant=${BANK}&action=auth.login.failure`,
  ],
];
for (const [label, f, before, expected] of QUERIES) {
  test(`FR-22: audit query — ${label}`, () => {
    assert.equal(a.auditQuery(f, before), expected);
  });
}

test('FR-22: the action list and page sizes are the API’s own (schema enum, 1–100)', () => {
  assert.ok(a.AUDIT_ACTIONS.includes('auth.login.success'));
  assert.ok(a.AUDIT_ACTIONS.includes('ops.purge.bank'));
  assert.deepEqual([...a.AUDIT_SIZES], [25, 50, 100]);
  assert.ok(a.AUDIT_SIZES.includes(a.FIRST_AUDIT.limit as 50));
});

const ITEM = {
  id: '7',
  tenantId: BANK,
  actorId: null,
  action: 'user.create',
  target: 'user:1',
  ip: '10.0.0.1',
  at: '2026-12-01T08:00:00.000Z',
  meta: {},
};
const answer =
  (status: number, body: unknown, seen: string[] = []): FetchLike =>
  async (url) => {
    seen.push(url);
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };

test('FR-22: loadAudit calls GET /api/v1/platform/audit with the query and validates the answer', async () => {
  const seen: string[] = [];
  const ok = await a.loadAudit(
    a.FIRST_AUDIT,
    '42',
    answer(200, { items: [ITEM], nextBefore: '7' }, seen),
  );
  assert.deepEqual(seen, ['/api/v1/platform/audit?before=42&limit=50']);
  assert.ok(ok.ok);
  assert.equal(ok.value.items[0]?.ip, '10.0.0.1');
  const bad = await a.loadAudit(a.FIRST_AUDIT, null, answer(200, { items: 'x' }));
  assert.deepEqual(bad, { ok: false, error: { kind: 'server' } });
  const denied = await a.loadAudit(a.FIRST_AUDIT, null, answer(403, { status: 403 }));
  assert.deepEqual(denied, { ok: false, error: { kind: 'forbidden' } });
});

test('FR-22: keyset paging — newest has no newer page; older needs a cursor; newer pops to the first', () => {
  const first = a.FIRST_PAGE;
  assert.equal(a.current(first), null);
  assert.equal(a.newer(first), first, 'no page newer than the newest');
  assert.equal(a.older(first, null), first, 'no cursor → no older page');
  const second = a.older(first, '50');
  const third = a.older(second, '10');
  assert.deepEqual(third, [null, '50', '10']);
  assert.equal(a.current(third), '10');
  assert.deepEqual(a.newer(third), [null, '50']);
  assert.equal(a.current(a.newer(a.newer(third))), null);
});

test('FR-22/FR-25: bank label and time follow the interface language (Riyadh time, Latin digits)', () => {
  const t = { nameAr: 'بنك الرياض', nameEn: 'Riyad Bank', slug: 'riyad' };
  setLocale('ar', noStorage);
  assert.equal(a.bankName(t), 'بنك الرياض · riyad');
  const ar = a.formatAt('2026-12-01T08:00:00.000Z');
  assert.match(ar, /11:00:00/, ar);
  assert.match(ar, /2026/);
  setLocale('en', noStorage);
  assert.equal(a.bankName(t), 'Riyad Bank · riyad');
  assert.match(a.formatAt('2026-12-01T21:30:05.000Z'), /2 Dec 2026, 00:30:05/);
});
