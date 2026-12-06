// T-21 / T-22 (FR-17, FR-19 UI): the download client against a fake fetch — the file and its name,
// each refusal mapped to what the user is told (busy with its wait, too many rows, revoked, role,
// session ended, network), and the export URL of the table on screen (no paging).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CERTIFICATE_REVOKED, EXPORT_TOO_LARGE, PDF_BUSY } from '@beh/shared';
import { type FetchLike, setUnauthorizedHandler } from '../../apps/web/src/lib/api.ts';
import * as d from '../../apps/web/src/lib/download.ts';
import { FIRST_TABLE, NO_REPORT_FILTER } from '../../apps/web/src/lib/reports.ts';

const answer =
  (status: number, body: BodyInit | null, headers: Record<string, string>): FetchLike =>
  async () =>
    new Response(body, { status, headers });
const problem = (status: number, type: string, extra: Record<string, string> = {}) =>
  answer(status, JSON.stringify({ type, status }), {
    'content-type': 'application/problem+json',
    ...extra,
  });

/** T-25: the 422 of an export over its format's cap names the cap. */
const tooLarge = (maxRows: unknown) =>
  answer(422, JSON.stringify({ type: EXPORT_TOO_LARGE, status: 422, maxRows }), {
    'content-type': 'application/problem+json',
  });

test('FR-17/FR-19: a file — its bytes and the server-given name (else the fallback)', async () => {
  const ok = await d.fetchFile(
    '/learn/certificate.pdf',
    'x.pdf',
    answer(200, '%PDF-1.4', {
      'content-type': 'application/pdf',
      'content-disposition': 'attachment; filename="certificate-IC-BE-2026-000001.pdf"',
    }),
  );
  assert.ok(ok.ok);
  assert.equal(ok.file.filename, 'certificate-IC-BE-2026-000001.pdf');
  assert.equal(await ok.file.blob.text(), '%PDF-1.4');
  const bare = await d.fetchFile('/x', 'fallback.xlsx', answer(200, 'PK', {}));
  assert.ok(bare.ok && bare.file.filename === 'fallback.xlsx');
  assert.equal(d.attachmentName('attachment; filename="../etc/passwd"', 'f'), 'f', 'no paths');
  assert.equal(d.attachmentName(null, 'f'), 'f');
});

test('FR-17/FR-19: refusals — busy (Retry-After), too large, revoked, roles, session, network', async () => {
  const cases: Array<[FetchLike, d.DownloadError]> = [
    [problem(503, PDF_BUSY, { 'retry-after': '5' }), { kind: 'busy', retryAfter: 5 }],
    [problem(422, EXPORT_TOO_LARGE), { kind: 'tooLarge', maxRows: 10_000 }],
    [tooLarge(2000), { kind: 'tooLarge', maxRows: 2000 }],
    [tooLarge(10_000), { kind: 'tooLarge', maxRows: 10_000 }],
    [tooLarge('2000'), { kind: 'tooLarge', maxRows: 10_000 }],
    [problem(409, CERTIFICATE_REVOKED), { kind: 'revoked' }],
    [problem(422, 'about:blank'), { kind: 'invalid' }],
    [problem(409, 'urn:other'), { kind: 'invalid' }],
    [problem(403, 'urn:beh:problem:privacy-ack-required'), { kind: 'forbidden' }],
    [problem(403, 'about:blank'), { kind: 'forbidden' }],
    [problem(404, 'about:blank'), { kind: 'notFound' }],
    // T-25: another export of the session running, the bank's export rate, a saturated server.
    [problem(429, 'about:blank', { 'retry-after': '3' }), { kind: 'busy', retryAfter: 3 }],
    [problem(503, 'about:blank', { 'retry-after': '7' }), { kind: 'busy', retryAfter: 7 }],
    [problem(503, 'about:blank'), { kind: 'server' }],
    [answer(500, 'oops', { 'content-type': 'text/plain' }), { kind: 'server' }],
    [answer(500, '{bad json', { 'content-type': 'application/json' }), { kind: 'server' }],
  ];
  for (const [fetchImpl, want] of cases) {
    const res = await d.fetchFile('/x', 'f', fetchImpl);
    assert.deepEqual(res, { ok: false, error: want });
  }
  let ended = 0;
  setUnauthorizedHandler(() => {
    ended += 1;
  });
  const out = await d.fetchFile('/x', 'f', problem(401, 'about:blank'));
  assert.deepEqual(out, { ok: false, error: { kind: 'unauthorized' } });
  assert.equal(ended, 1, 'a lost session goes back to sign-in');
  setUnauthorizedHandler(() => undefined);
  const net = await d.fetchFile('/x', 'f', async () => {
    throw new TypeError('offline');
  });
  assert.deepEqual(net, { ok: false, error: { kind: 'network' } });
});

test('FR-17/FR-19: every refusal has a message in Arabic', () => {
  const kinds: d.DownloadError[] = [
    { kind: 'busy', retryAfter: 5 },
    { kind: 'tooLarge', maxRows: 10_000 },
    { kind: 'revoked' },
    { kind: 'network' },
    { kind: 'forbidden' },
    { kind: 'notFound' },
    { kind: 'server' },
    { kind: 'invalid' },
  ];
  const texts = kinds.map(d.downloadErrorText);
  for (const t of texts) assert.match(t, /[؀-ۿ]/);
  assert.ok(texts[0]?.includes('5'));
  assert.ok(texts[1]?.includes('10,000'));
  assert.ok(!texts[1]?.includes('PDF'));
  // T-25 / FR-17: a PDF over its 2,000-row cap points to Excel (10,000) or narrower filters.
  const pdfText = d.downloadErrorText({ kind: 'tooLarge', maxRows: 2000 });
  for (const part of ['2,000', 'PDF', 'Excel', '10,000', 'ضيّق التصفية']) {
    assert.ok(pdfText.includes(part), part);
  }
});

test('FR-17: the export URL is the table on screen — filters, search, sort; no paging', () => {
  assert.equal(
    d.exportPath(NO_REPORT_FILTER, FIRST_TABLE, 'xlsx'),
    '/reports/export?sort=name&dir=asc&format=xlsx',
  );
  const f = {
    branch: '00000000-0000-4000-8000-000000000001',
    from: '2026-01-01',
    to: '2026-01-31',
  };
  const t = {
    ...FIRST_TABLE,
    q: ' سارة ',
    sort: 'average' as const,
    dir: 'desc' as const,
    page: 7,
  };
  const url = new URL(`https://x${d.exportPath(f, t, 'pdf')}`);
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    branch: f.branch,
    from: f.from,
    to: f.to,
    q: 'سارة',
    sort: 'average',
    dir: 'desc',
    format: 'pdf',
  });
});
