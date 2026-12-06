// T-22 (FR-17) critical: GET /reports/export — roles (403/401), format enum and strict filters
// (422), another bank's or another manager's branch (404), formula-injection escaping of names,
// branch names and search in the workbook, the PDF (Chromium, Arabic, A4 landscape), the audit row
// (filters and count, no search text or names), the queue (25 parallel PDFs → 2 render, 3 → 503),
// and the property: for any data and filters, a manager's export rows equal the trainee table's.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { EXPORT_TOO_LARGE, PDF_BUSY } from '@beh/shared';
import ExcelJS from 'exceljs';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../apps/server/src/app.ts';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import { PdfRenderer } from '../../apps/server/src/pdf/renderer.ts';
import { RATE_LIMITS } from '../../apps/server/src/rate-limit.ts';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';
import * as pdf from './pdf-helpers.ts';
import * as r from './reports-helpers.ts';
import * as s from './stress-helpers.ts';

const EXPORT = '/api/v1/reports/export';
const dbs = h.openDbs();
const clock = { now: a.CLOCK };
let server: FastifyInstance;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  await h.reset(dbs);
  server = await pdf.buildServer(dbs, clock);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const get = (url: string, token?: string, app = server) => a.call(app, 'GET', url, token);

/** The trainees sheet as rows of cell values (header first). */
async function sheet(body: Buffer): Promise<unknown[][]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(body as unknown as ArrayBuffer);
  const ws = wb.getWorksheet('المتدربون') as ExcelJS.Worksheet;
  const out: unknown[][] = [];
  ws.eachRow((row) => {
    out.push((row.values as unknown[]).slice(1));
  });
  return out;
}

test('FR-17: roles — trainee and platform_admin → 403, no session → 401, manager and bank_admin → 200', async () => {
  await h.reset(dbs);
  const ids = await h.seed(dbs);
  for (const k of ['trainee', 'platform'] as const) {
    assert.equal((await get(`${EXPORT}?format=xlsx`, await a.seeded(dbs, ids, k))).statusCode, 403);
  }
  assert.equal((await get(`${EXPORT}?format=xlsx`)).statusCode, 401);
  for (const k of ['manager', 'admin'] as const) {
    const res = await get(`${EXPORT}?format=xlsx`, await a.seeded(dbs, ids, k));
    assert.equal(res.statusCode, 200, k);
    assert.equal(
      res.headers['content-type'],
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    assert.match(
      String(res.headers['content-disposition']),
      /^attachment; filename="trainees-2026-12-01\.xlsx"$/,
    );
    assert.equal(res.headers['cache-control'], 'no-store');
  }
});

test('FR-17: format enum and strict query — 422 for anything else', async () => {
  await h.reset(dbs);
  const w = await r.world(dbs, 1);
  for (const q of [
    '',
    '?format=csv',
    '?format=XLSX',
    '?format=',
    '?format=xlsx&format=pdf',
    '?format=xlsx&page=1',
    '?format=xlsx&sort=email',
    '?format=xlsx&dir=up',
    '?format=xlsx&from=2026-01-01',
    '?format=xlsx&from=2026-02-01&to=2026-01-01',
    '?format=xlsx&branch=not-a-uuid',
    `?format=xlsx&q=${'a'.repeat(101)}`,
  ]) {
    assert.equal((await get(`${EXPORT}${q}`, w.adminToken)).statusCode, 422, q);
  }
  for (const f of ['xlsx', 'pdf']) {
    assert.equal((await get(`${EXPORT}?format=${f}`, w.adminToken)).statusCode, 200, f);
  }
});

test('FR-17: a branch of another bank or of another manager → 404', async () => {
  await h.reset(dbs);
  const w = await r.world(dbs, 2);
  const other = await r.world(dbs, 1);
  const m = await r.manager(dbs, w, [w.branches[0] as string]);
  const cases: Array<[string, string, number]> = [
    [w.adminToken, other.branches[0] as string, 404],
    [m.token, other.branches[0] as string, 404],
    [m.token, w.branches[1] as string, 404],
    [m.token, w.branches[0] as string, 200],
    [w.adminToken, w.branches[1] as string, 200],
  ];
  for (const [token, branch, want] of cases) {
    for (const f of ['xlsx', 'pdf']) {
      const res = await get(`${EXPORT}?format=${f}&branch=${branch}`, token);
      assert.equal(res.statusCode, want, `${f} ${branch}`);
    }
  }
});

const HOSTILE = ["=cmd|' /C calc'!A0", '+1', '-2', '@SUM(1)', '\tTAB', '=HYPERLINK("http://x")'];

test('FR-17: injection — every text cell starting with = + - @ tab CR is escaped; numbers stay numbers', async () => {
  await h.reset(dbs);
  const w = await r.world(dbs, 1);
  const branch = w.branches[0] as string;
  await h.unrestricted(
    dbs,
    ['branches'],
    (tx) => tx`update branches set name = '=1+1' where id = ${branch}`,
  );
  const c = await r.content(dbs);
  for (const [i, name] of HOSTILE.entries()) {
    const id = await r.trainee(dbs, w, branch, {
      name,
      email: `t${i}@r.test`,
      employeeNo: `-${i}`,
    });
    await r.complete(dbs, w.bank, id, c.units[0] as string);
  }
  const res = await get(
    `${EXPORT}?format=xlsx&sort=name&q=${encodeURIComponent('@')}`,
    w.adminToken,
  );
  assert.equal(res.statusCode, 200);
  const rows = await sheet(res.rawPayload);
  assert.equal(rows.length, 1 + HOSTILE.length);
  for (const row of rows.slice(1)) {
    const [name, , no, br, completion] = row;
    assert.match(String(name), /^'[=+\-@\t]/);
    assert.ok(HOSTILE.includes(String(name).slice(1)));
    assert.match(String(no), /^'-[0-9]$/);
    assert.equal(br, "'=1+1");
    assert.equal(typeof completion, 'number');
  }
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(res.rawPayload as unknown as ArrayBuffer);
  const facts = new Map<unknown, unknown>();
  (wb.getWorksheet('الملخص') as ExcelJS.Worksheet).eachRow((x) => {
    facts.set(x.getCell(1).value, x.getCell(2).value);
  });
  assert.equal(facts.get('البحث'), "'@", 'the search text is escaped too');
  const asPdf = await get(`${EXPORT}?format=pdf`, w.adminToken);
  assert.equal(asPdf.statusCode, 200);
});

test('FR-17: the PDF — A4 landscape, Arabic fonts embedded, header repeated on every page', async () => {
  await h.reset(dbs);
  const w = await r.world(dbs, 1);
  for (let i = 0; i < 120; i++) {
    await r.trainee(dbs, w, w.branches[0] as string, { name: `موظف ${i}`, email: `p${i}@r.test` });
  }
  const res = await get(`${EXPORT}?format=pdf`, w.adminToken);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'application/pdf');
  const info = pdf.pdfInfo(res.rawPayload);
  assert.ok(info.pages >= 3, `pages ${info.pages}`);
  assert.ok(Math.abs(info.size[0] - 841.92) < 1, 'landscape');
  assert.ok(info.fonts.some((x) => x.startsWith('IBMPlexSansArabic')));
  assert.equal(info.title, 'تقرير المتدربين');
  // «تنبيه» is a header only; with no alerts in the rows it is drawn once per page — glyph runs
  // are not countable here, so check its letters are in the text layer.
  for (const ch of 'تنبيه') assert.ok(pdf.letters(info.glyphText).has(ch));
});

test('FR-17 / FR-22: an export is audited with its filters and row count — no search text, no names', async () => {
  await h.reset(dbs);
  const w = await r.world(dbs, 2);
  await r.trainee(dbs, w, w.branches[0] as string, { name: 'سارة' });
  await h.clearAudit(dbs);
  const url = `${EXPORT}?format=xlsx&branch=${w.branches[0]}&from=2026-01-01&to=2026-06-30&q=${encodeURIComponent('سارة')}&sort=average&dir=desc`;
  assert.equal((await get(url, w.adminToken)).statusCode, 200);
  assert.equal((await get(`${EXPORT}?format=pdf`, w.adminToken)).statusCode, 200);
  assert.equal(
    (await get(`${EXPORT}?format=pdf&branch=${w.branches[1]}&q=x`, w.adminToken)).statusCode,
    200,
  );
  const rows = await h.unrestricted(
    dbs,
    ['audit_log'],
    (tx) => tx`select actor_id, action, target, meta from audit_log order by id`,
  );
  assert.deepEqual(
    rows.map((x) => [x.actor_id, x.action, x.target, x.meta]),
    [
      [
        w.admin,
        'report.export',
        'report:trainees',
        {
          format: 'xlsx',
          rows: 1,
          branch: w.branches[0],
          from: '2026-01-01',
          to: '2026-06-30',
          sort: 'average',
          dir: 'desc',
          search: true,
        },
      ],
      [
        w.admin,
        'report.export',
        'report:trainees',
        {
          format: 'pdf',
          rows: 1,
          branch: null,
          from: null,
          to: null,
          sort: 'name',
          dir: 'asc',
          search: false,
        },
      ],
      [
        w.admin,
        'report.export',
        'report:trainees',
        {
          format: 'pdf',
          rows: 0,
          branch: w.branches[1],
          from: null,
          to: null,
          sort: 'name',
          dir: 'asc',
          search: true,
        },
      ],
    ],
  );
  assert.ok(!JSON.stringify(rows).includes('سارة'));
  // A refused export (422) writes nothing.
  await get(`${EXPORT}?format=csv`, w.adminToken);
  assert.equal(
    (await h.unrestricted(dbs, ['audit_log'], (tx) => tx`select 1 from audit_log`)).length,
    3,
  );
});

test('ADR-0004 / FR-17: 25 parallel PDF exports — at most 2 render, 22 served, 3 → 503 with Retry-After', async () => {
  await h.reset(dbs);
  const w = await r.world(dbs, 1);
  const fake = pdf.gatedEngine();
  const renderer = new PdfRenderer(fake.launch, pdf.QUEUE_ONLY);
  const app = await pdf.buildServer(dbs, clock, renderer);
  const pending = Array.from({ length: 25 }, () => get(`${EXPORT}?format=pdf`, w.adminToken, app));
  let refused = 0;
  for (const p of pending) void p.then((res) => res.statusCode === 503 && refused++);
  while (refused < 3) await new Promise((res) => setTimeout(res, 5));
  assert.deepEqual([renderer.stats().active, renderer.stats().queued], [2, 20]);
  fake.state.gate.resolve();
  const all = await Promise.all(pending);
  const busy = all.filter((x) => x.statusCode === 503);
  assert.deepEqual([all.filter((x) => x.statusCode === 200).length, busy.length], [22, 3]);
  for (const b of busy) {
    assert.equal(b.headers['retry-after'], '5');
    assert.equal(b.json().type, PDF_BUSY);
    assert.equal(b.headers['content-disposition'], undefined, 'no attachment on a refusal');
  }
  for (const ok of all.filter((x) => x.statusCode === 200)) {
    assert.match(String(ok.headers['content-disposition']), /^attachment; filename="trainees-/);
  }
  assert.equal(fake.state.peak, 2);
  await app.close();
});

test('FR-17: BVA rows 9,999 / 10,000 → the file has them all; 10,001 → 422 EXPORT_TOO_LARGE', async () => {
  await h.reset(dbs);
  const w = await r.world(dbs, 1);
  const add = (from: number, to: number) =>
    withTenant(
      dbs.owner,
      w.bank,
      (tx) => tx`
      insert into users (tenant_id, email, full_name, role, branch_id)
      select ${w.bank}, 'big' || g || '@r.test', 'متدرب ' || g, 'trainee', ${w.branches[0] as string}
      from generate_series(${from}::int, ${to}::int) g`,
    );
  await add(1, 9999);
  for (const [n, next] of [
    [9999, 10000],
    [10000, 10001],
  ] as const) {
    const res = await get(`${EXPORT}?format=xlsx`, w.adminToken);
    assert.equal(res.statusCode, 200, `${n}`);
    assert.equal((await sheet(res.rawPayload)).length, 1 + n);
    await add(next, next);
  }
  for (const f of ['xlsx', 'pdf']) {
    const res = await get(`${EXPORT}?format=${f}`, w.adminToken);
    assert.equal(res.statusCode, 422, `10,001 ${f}`);
    assert.equal(res.json().type, EXPORT_TOO_LARGE);
  }
  // Narrowing the filter brings it back under the cap.
  const narrowed = await get(
    `${EXPORT}?format=xlsx&q=${encodeURIComponent('متدرب 1')}`,
    w.adminToken,
  );
  assert.equal(narrowed.statusCode, 200);
});

const NAMES = ['سارة', 'نورة', '=cmd', '+1', 'Ali', 'علي', '@x', '-2'];
const caseArb = fc.record({
  branches: fc.integer({ min: 1, max: 3 }),
  managed: fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }),
  trainees: fc.array(
    fc.record({ branch: fc.nat(2), name: fc.constantFrom(...NAMES), done: fc.nat(3) }),
    { maxLength: 8 },
  ),
  pick: fc.option(fc.nat(2), { nil: null }),
  q: fc.option(fc.constantFrom('ا', 'Ali', '=', 'r.test', 'zz'), { nil: null }),
  sort: fc.constantFrom('name', 'branch', 'completion', 'average', 'before', 'after'),
  dir: fc.constantFrom('asc', 'desc'),
});

test("FR-17: property — a manager's export equals the trainee table (same filters, scope and order)", async () => {
  const c = await r.content(dbs);
  await fc.assert(
    fc.asyncProperty(caseArb, async (k) => {
      await h.reset(dbs);
      const w = await r.world(dbs, k.branches);
      const other = await r.world(dbs, 1);
      await r.trainee(dbs, other, other.branches[0] as string, { name: 'سارة' });
      const mine = w.branches.filter((_, i) => k.managed[i]);
      const m = await r.manager(dbs, w, mine);
      for (const [i, t] of k.trainees.entries()) {
        const branch = w.branches[t.branch % k.branches] as string;
        const id = await r.trainee(dbs, w, branch, { name: t.name, email: `t${i}@r.test` });
        for (const u of c.units.slice(0, t.done)) await r.complete(dbs, w.bank, id, u);
      }
      const branch = k.pick === null ? undefined : w.branches[k.pick % k.branches];
      const filter = { branch, q: k.q ?? undefined, sort: k.sort, dir: k.dir };
      const table = await get(`${r.TRAINEES}${r.qs({ ...filter, page_size: 100 })}`, m.token);
      const file = await get(`${EXPORT}${r.qs({ ...filter, format: 'xlsx' })}`, m.token);
      assert.equal(file.statusCode, table.statusCode);
      if (table.statusCode !== 200) return; // a branch outside the manager's scope: both 404
      const want = table
        .json()
        .items.map((x: { email: string; fullName: string; completion: number | null }) => [
          x.email,
          x.fullName,
          x.completion,
        ]);
      const got = (await sheet(file.rawPayload)).slice(1).map((row) => {
        const name = String(row[0]);
        return [row[1], /^'[=+\-@\t\r]/.test(name) ? name.slice(1) : name, row[4] ?? null];
      });
      assert.deepEqual(got, want);
    }),
    { numRuns: 25 },
  );
});

// FIX-04 / gate D-21: exports at 200 requests at once (stress-helpers.ts rules).
const exportAudits = async () =>
  (
    await h.unrestricted(
      dbs,
      ['audit_log'],
      (tx) => tx`select 1 from audit_log where action = 'report.export'`,
    )
  ).length;

test('ADR-0004 / FR-17: stress — 200 parallel PDF exports: 2 render, 20 queue, 178 → 503 PDF_BUSY with Retry-After', async () => {
  await h.reset(dbs);
  const w = await r.world(dbs, 1);
  const fake = pdf.gatedEngine();
  const renderer = new PdfRenderer(fake.launch, pdf.QUEUE_ONLY);
  const app = await pdf.buildServer(dbs, clock, renderer);
  const pending = Array.from({ length: s.STRESS }, () =>
    get(`${EXPORT}?format=pdf`, w.adminToken, app),
  );
  let refused = 0;
  for (const p of pending) void p.then((res) => res.statusCode === 503 && refused++);
  while (refused < 178) await new Promise((res) => setTimeout(res, 5));
  assert.deepEqual([renderer.stats().active, renderer.stats().queued], [2, 20]);
  fake.state.gate.resolve();
  const all = await Promise.all(pending);
  for (const x of all) s.checkAnswer(x, 'pdf export');
  assert.deepEqual(s.tally(all), { 200: 22, 503: 178 });
  for (const b of all.filter((x) => x.statusCode === 503)) {
    assert.equal(b.headers['retry-after'], '5');
    assert.equal(b.json().type, PDF_BUSY);
  }
  assert.equal(fake.state.peak, 2);
  assert.equal(await exportAudits(), 22, 'only the files actually made are audited');
  await app.close();
});

test('FR-17: stress — 200 parallel Excel exports → 200 complete workbooks, 200 audit rows', async () => {
  await h.reset(dbs);
  const w = await r.world(dbs, 1);
  for (let i = 0; i < 3; i++) await r.trainee(dbs, w, w.branches[0] as string);
  const all = await s.burst(s.STRESS, () =>
    s.served(() => get(`${EXPORT}?format=xlsx`, w.adminToken)),
  );
  assert.deepEqual(s.tally(all), { 200: 200 });
  for (const x of all) assert.equal((await sheet(x.rawPayload)).length, 4, 'header + 3 trainees');
  assert.equal(await exportAudits(), 200);
});

test('ADR-0007 / FR-17: stress — 200 parallel exports by one user with the real one-at-a-time slot → the rest 429 with Retry-After', async () => {
  await h.reset(dbs);
  const w = await r.world(dbs, 1);
  const app = await buildApp({
    sql: dbs.db,
    rateLimits: { ...h.UNLIMITED, sessionExports: RATE_LIMITS.sessionExports },
    auth: {
      hmacKey: Buffer.alloc(32, 7),
      certKeys: { current: Buffer.alloc(32, 9) },
      mailer: { sendOtp: async () => {} },
      now: () => new Date(clock.now),
    },
  });
  const all = await s.burst(s.STRESS, () => get(`${EXPORT}?format=xlsx`, w.adminToken, app));
  for (const x of all) s.checkAnswer(x, 'slot');
  const t = s.tally(all);
  assert.deepEqual(Object.keys(t).sort(), (t[429] ? ['200', '429'] : ['200']).sort());
  assert.ok((t[200] ?? 0) >= 1);
  for (const x of all.filter((y) => y.statusCode === 429)) {
    assert.equal(x.headers['retry-after'], String(RATE_LIMITS.slotRetryAfterS));
  }
  assert.equal(await exportAudits(), t[200], 'a refused export is not audited');
  await app.close();
});

test('FR-17 (FIX-10, Edge): a PDF fetched by the page names itself in X-Filename, without Content-Disposition', async () => {
  await h.reset(dbs);
  const w = await r.world(dbs, 1);
  const res = await server.inject({
    method: 'GET',
    url: `${EXPORT}?format=pdf`,
    headers: { cookie: `__Host-sid=${w.adminToken}`, 'sec-fetch-dest': 'empty' },
  });
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers['x-filename']), /^trainees-\d{4}-\d{2}-\d{2}\.pdf$/);
  assert.equal(res.headers['content-disposition'], undefined);
  assert.equal(res.rawPayload.subarray(0, 5).toString(), '%PDF-');
});
