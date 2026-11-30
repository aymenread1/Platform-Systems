// T-15 / T-16 (FR-07 UI): the import client — the pre-upload check at its boundaries (name and
// size), a decision table of upload answers → preview or Arabic message, the preview-page and
// commit calls against a fake fetch, and an Arabic text for every file error, row reason and
// commit conflict.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  IMPORT_EXPIRED,
  IMPORT_FILE_ERRORS,
  IMPORT_MAX_BYTES,
  IMPORT_NOTHING,
  IMPORT_STALE,
  type ImportPreview,
  importFileProblem,
  importReasonSchema,
  SEATS_FULL,
} from '@beh/shared';
import type { FetchLike } from '../../apps/web/src/lib/api.ts';
import { CONFLICT_TEXT } from '../../apps/web/src/lib/form.ts';
import * as imp from '../../apps/web/src/lib/imports.ts';

const ID = '00000000-0000-4000-8000-000000000001';
const PREVIEW: ImportPreview = {
  id: ID,
  status: 'pending',
  expiresAt: '2026-12-01T09:00:00.000Z',
  total: 3,
  valid: 2,
  invalid: 1,
  newBranches: { count: 1, names: ['فرع جديد'] },
  seats: { used: 3, limit: 5, needed: 2 },
  errors: {
    items: [{ row: 4, fullName: 'x', email: 'bad', reasons: ['full_name', 'email'] }],
    total: 1,
    offset: 0,
    limit: 50,
  },
  result: null,
};

test('FR-07 UI: precheck — extension and size BVA (0, 1, max, max + 1)', () => {
  const table: Array<[string, number, string | null]> = [
    ['u.csv', 1, null],
    ['U.XLSX', IMPORT_MAX_BYTES, null],
    ['u.csv', IMPORT_MAX_BYTES + 1, imp.FILE_ERROR_TEXT['too-large']],
    ['u.csv', 0, imp.FILE_ERROR_TEXT.empty],
    ['u.xlsm', 10, imp.FILE_ERROR_TEXT.macro],
    ['u.xls', 10, imp.FILE_ERROR_TEXT.type],
    ['u.csv.txt', 10, imp.FILE_ERROR_TEXT.type],
  ];
  for (const [name, size, want] of table) {
    const out = imp.precheck({ name, size });
    assert.equal(out === null ? null : !out.ok && out.message, want, `${name} ${size}`);
  }
});

test('FR-07 UI: upload answers — decision table (status × body) → preview or message', () => {
  const ok = imp.uploadOutcome(201, PREVIEW, null, 0);
  assert.deepEqual(ok, { ok: true, value: PREVIEW });
  const bad = imp.uploadOutcome(201, { ...PREVIEW, total: 'x' }, null, 0);
  assert.equal(!bad.ok && bad.error?.kind, 'server');
  assert.equal(!imp.uploadOutcome(413, null, null, 0).ok, true);
  for (const code of IMPORT_FILE_ERRORS) {
    const out = imp.uploadOutcome(422, { type: importFileProblem(code) }, null, 0);
    assert.deepEqual(out, { ok: false, message: imp.FILE_ERROR_TEXT[code], error: null }, code);
  }
  const table: Array<[number, unknown, string]> = [
    [422, { type: 'about:blank' }, 'invalid'],
    [401, null, 'unauthorized'],
    [403, { type: 'about:blank' }, 'forbidden'],
    [429, null, 'limited'],
    [500, null, 'server'],
    [0, null, 'server'],
  ];
  for (const [status, body, kind] of table) {
    const out = imp.uploadOutcome(status, body, '30', 0);
    assert.equal(!out.ok && out.error?.kind, kind, `${status}`);
    assert.ok(!out.ok && out.message.length > 0);
  }
});

function fake(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const type = status >= 400 ? 'application/problem+json' : 'application/json';
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });
  };
  return { calls, fetchImpl };
}

test('FR-07 UI: preview page and commit — URL and method; 409 type passed on', async () => {
  const page = fake(200, PREVIEW);
  assert.ok((await imp.loadImportPage(ID, 50, page.fetchImpl)).ok);
  assert.deepEqual(
    [page.calls[0]?.init.method, page.calls[0]?.url],
    ['GET', `/api/v1/admin/imports/${ID}?offset=50&limit=${imp.PREVIEW_PAGE}`],
  );
  const commit = fake(200, {
    ...PREVIEW,
    status: 'committed',
    result: { created: 2, branches: 1 },
  });
  const out = await imp.commitImport(ID, commit.fetchImpl);
  assert.equal(out.ok && out.value.result?.created, 2);
  assert.deepEqual(
    [commit.calls[0]?.init.method, commit.calls[0]?.url],
    ['POST', `/api/v1/admin/imports/${ID}/commit`],
  );
  const stale = await imp.commitImport(ID, fake(409, { type: IMPORT_STALE }).fetchImpl);
  assert.deepEqual(!stale.ok && stale.error, { kind: 'conflict', type: IMPORT_STALE });
});

test('FR-07 UI: texts — every file error, row reason and commit conflict has Arabic words', () => {
  for (const code of [...IMPORT_FILE_ERRORS, 'too-large'] as const) {
    assert.match(imp.FILE_ERROR_TEXT[code], /[؀-ۿ]/, code);
  }
  for (const r of importReasonSchema.options) assert.match(imp.REASON_TEXT[r], /[؀-ۿ]/, r);
  assert.equal(imp.REASON_TEXT.email_taken, 'البريد مستخدم');
  assert.equal(
    imp.reasonsText(['full_name', 'email']),
    'الاسم الكامل من 2 إلى 100 حرف، البريد الإلكتروني غير صحيح',
  );
  for (const t of [IMPORT_EXPIRED, IMPORT_STALE, IMPORT_NOTHING, SEATS_FULL]) {
    assert.ok(CONFLICT_TEXT[t], t);
  }
});

test('FR-07 UI: seats after the import — BVA around zero', () => {
  const at = (needed: number) =>
    imp.seatsAfter({ ...PREVIEW, seats: { used: 3, limit: 5, needed } });
  assert.deepEqual([1, 2, 3].map(at), [1, 0, -1]);
});
