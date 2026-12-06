// FIX-02 / FR-17 (critical, D-02): robust worst case over the four interacting variables of
// GET /reports/export — format × matching rows × caller scope × filters — in full (7 × 8 × 7 × 7 =
// 2,744 requests). Values come from the SRS constraints:
//   format (7): xlsx, pdf; out of the enum: csv, XLSX, empty, missing, given twice.
//   rows (8): the union of both formats' robust BVA values — 0, 1, PDF 1,999 / 2,000 / 2,001,
//     XLSX 9,999 / 10,000 / 10,001. Each value is a bank of its own with that many trainees in
//     branch X (branch Y empty), seeded once in bulk.
//   scope (7): bank_admin, manager of X, of Y, of X and Y, of no branch; trainee (403); none (401).
//   filters (7): none; branch X + sort completion desc; a 366-day period (max) + a search every
//     name matches + sort branch; a 100-character search (max) matching no one; branch Y + sort
//     after desc; a 367-day period (422); a 101-character search (422).
// The 5ⁿ table is the subset without the out-of-range values. The filters are crossed in full
// here (not 3-wise) because they decide the row count, which interacts with the format's cap.
// Oracle: 401 / 403 by role; 422 for a bad format or filter; 404 for a branch outside the
// caller's scope; rows = R when the scope and filters keep branch X, else 0; rows over the
// format's cap → 422 EXPORT_TOO_LARGE with maxRows; else 200 with exactly that many rows in the
// file (PDF HTML rows, XLSX sheet rows).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { EXPORT_MAX_ROWS, EXPORT_TOO_LARGE, PDF_MAX_ROWS } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import { unzip } from '../../apps/server/src/modules/imports/zip.ts';
import { PdfRenderer } from '../../apps/server/src/pdf/renderer.ts';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';
import * as pdf from './pdf-helpers.ts';
import * as r from './reports-helpers.ts';

const dbs = h.openDbs();
const fake = pdf.gatedEngine();
let server: FastifyInstance;

const ROWS = [
  0,
  1,
  PDF_MAX_ROWS - 1,
  PDF_MAX_ROWS,
  PDF_MAX_ROWS + 1,
  EXPORT_MAX_ROWS - 1,
  EXPORT_MAX_ROWS,
  EXPORT_MAX_ROWS + 1,
];
const FORMATS = [
  'format=xlsx',
  'format=pdf',
  'format=csv',
  'format=XLSX',
  'format=',
  '',
  'format=xlsx&format=pdf',
];
const SCOPES = ['admin', 'mgrX', 'mgrY', 'mgrXY', 'mgrNone', 'trainee', 'anon'] as const;
type Scope = (typeof SCOPES)[number];

interface Bank {
  rows: number;
  x: string;
  y: string;
  tokens: Record<Scope, string | undefined>;
}

/** A filter profile: query text for a bank, whether it is valid, and which branch it names. */
const FILTERS: ReadonlyArray<{
  name: string;
  q: (b: Bank) => string;
  valid: boolean;
  branch?: 'x' | 'y';
  keepsAll: boolean;
}> = [
  { name: 'none', q: () => '', valid: true, keepsAll: true },
  {
    name: 'X completion desc',
    q: (b) => `&branch=${b.x}&sort=completion&dir=desc`,
    valid: true,
    branch: 'x',
    keepsAll: true,
  },
  {
    name: '366 days + search all + sort branch',
    q: () => `&from=2025-06-01&to=2026-06-02&q=${encodeURIComponent('متدرب')}&sort=branch`,
    valid: true,
    keepsAll: true,
  },
  {
    name: 'search 100 no match',
    q: () => `&q=${encodeURIComponent('ز'.repeat(100))}`,
    valid: true,
    keepsAll: false,
  },
  {
    name: 'Y after desc',
    q: (b) => `&branch=${b.y}&sort=after&dir=desc`,
    valid: true,
    branch: 'y',
    keepsAll: false,
  },
  { name: '367 days', q: () => '&from=2025-06-01&to=2026-06-03', valid: false, keepsAll: false },
  { name: 'search 101', q: () => `&q=${'a'.repeat(101)}`, valid: false, keepsAll: false },
];

const SEES: Record<Scope, { x: boolean; y: boolean }> = {
  admin: { x: true, y: true },
  mgrX: { x: true, y: false },
  mgrY: { x: false, y: true },
  mgrXY: { x: true, y: true },
  mgrNone: { x: false, y: false },
  trainee: { x: false, y: false },
  anon: { x: false, y: false },
};

async function seedBank(rows: number, probe: string): Promise<Bank> {
  const w = await r.world(dbs, 2);
  const [x, y] = w.branches as [string, string];
  await withTenant(
    dbs.owner,
    w.bank,
    (tx) => tx`
    insert into users (tenant_id, email, full_name, employee_no, role, branch_id)
    select ${w.bank}, 'x' || g || '-' || ${w.bank.slice(0, 8)} || '@wc.test', 'متدرب ' || g, 'E' || g,
           'trainee', ${x}
    from generate_series(1, ${rows}::int) g`,
  );
  const mgr = async (branches: string[]) => (await r.manager(dbs, w, branches)).token;
  return {
    rows,
    x,
    y,
    tokens: {
      admin: w.adminToken,
      mgrX: await mgr([x]),
      mgrY: await mgr([y]),
      mgrXY: await mgr([x, y]),
      mgrNone: await mgr([]),
      trainee: probe,
      anon: undefined,
    },
  };
}

let banks: Bank[] = [];

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  await h.reset(dbs);
  fake.state.gate.resolve();
  server = await pdf.buildServer(
    dbs,
    { now: a.CLOCK },
    new PdfRenderer(fake.launch, pdf.QUEUE_ONLY),
  );
  const other = await r.world(dbs, 1);
  const t = await r.trainee(dbs, other, other.branches[0] as string);
  const probe = await a.sessionFor(dbs, t, other.bank);
  banks = [];
  for (const n of ROWS) banks.push(await seedBank(n, probe));
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

type Want =
  | { status: 200; rows: number }
  | { status: 401 | 403 | 404 }
  | { status: 422; maxRows?: number };

function oracle(format: string, b: Bank, scope: Scope, f: (typeof FILTERS)[number]): Want {
  if (scope === 'anon') return { status: 401 };
  if (scope === 'trainee') return { status: 403 };
  const fmt = format === 'format=xlsx' ? 'xlsx' : format === 'format=pdf' ? 'pdf' : null;
  if (!fmt || !f.valid) return { status: 422 };
  if (f.branch && !SEES[scope][f.branch]) return { status: 404 };
  const keepsX = f.keepsAll && SEES[scope].x;
  const rows = keepsX ? b.rows : 0;
  const cap = fmt === 'pdf' ? PDF_MAX_ROWS : EXPORT_MAX_ROWS;
  if (rows > cap) return { status: 422, maxRows: cap };
  return { status: 200, rows };
}

const ROW_TAG = /<row[\s>]/g;
/** Data rows in the file: the PDF's HTML table body, or the trainees sheet of the workbook. */
function rowsIn(format: string, body: Buffer): number {
  if (format === 'format=pdf') {
    const html = fake.state.html.at(-1) ?? '';
    if (html.includes('class="empty"')) return 0;
    return (html.match(/<tr>/g) ?? []).length - 1;
  }
  const sheets = unzip(body).filter((f) => /^xl\/worksheets\/sheet\d+\.xml$/.test(f.name));
  const trainees = sheets.sort((p, q) => p.name.localeCompare(q.name))[1];
  return (trainees?.data.toString('utf8').match(ROW_TAG) ?? []).length - 1;
}

/** One cell of the table: the request, its status and body checked against the oracle. */
async function cell(b: Bank, format: string, scope: Scope, f: (typeof FILTERS)[number]) {
  const want = oracle(format, b, scope, f);
  const label = `rows=${b.rows} ${format || '(no format)'} ${scope} [${f.name}]`;
  const url = `/api/v1/reports/export?${format}${f.q(b)}`;
  const res = await a.call(server, 'GET', url, b.tokens[scope]);
  assert.equal(res.statusCode, want.status, label);
  if (want.status === 422 && 'maxRows' in want) {
    assert.deepEqual(
      [res.json().type, res.json().maxRows],
      [EXPORT_TOO_LARGE, want.maxRows],
      label,
    );
  } else if (want.status === 422) {
    assert.notEqual(res.json().type, EXPORT_TOO_LARGE, label);
  }
  if (want.status === 200) {
    assert.equal(rowsIn(format, res.rawPayload), want.rows, label);
    assert.match(String(res.headers['content-disposition']), /^attachment; filename="trainees-/);
  }
  return `${want.status}${'maxRows' in want ? `:${want.maxRows}` : ''}`;
}

test('FR-17: worst case 7 × 8 × 7 × 7 — format × rows (PDF 1,999/2,000/2,001, XLSX 9,999/10,000/10,001) × scope × filters (2,744 exports)', async () => {
  const outcomes = new Map<string, number>();
  for (const b of banks) {
    for (const format of FORMATS) {
      for (const scope of SCOPES) {
        for (const f of FILTERS) {
          const k = await cell(b, format, scope, f);
          outcomes.set(k, (outcomes.get(k) ?? 0) + 1);
        }
      }
    }
  }
  const kinds = [
    '200',
    '401',
    '403',
    '404',
    '422',
    `422:${EXPORT_MAX_ROWS}`,
    `422:${PDF_MAX_ROWS}`,
  ];
  assert.deepEqual([...outcomes.keys()].sort(), kinds.sort(), 'every outcome class is reached');
  assert.equal(
    [...outcomes.values()].reduce((x, y) => x + y, 0),
    2744,
  );
  const audited = await a.auditRows(dbs, 'report.export');
  assert.equal(audited.length, outcomes.get('200'), 'every file (and only a file) is audited');
});
