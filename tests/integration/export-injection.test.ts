// Gate cycle 2 M2 (FR-17, critical): SQL and LIKE payloads in every query parameter that
// GET /reports/export accepts (q, branch, from, to, sort, dir, format, and an unknown name), for
// both formats. Free text (q) is data: the XLSX holds exactly this bank's trainees whose name
// contains the payload literally (no wildcard, no other bank's rows). Every other parameter is a
// closed set or a format, refused with 422 before any SQL. No 5xx; no table changes.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import ExcelJS from 'exceljs';
import type { FastifyInstance } from 'fastify';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';
import * as pdf from './pdf-helpers.ts';
import * as r from './reports-helpers.ts';

const EXPORT = '/api/v1/reports/export';
const dbs = h.openDbs();
let server: FastifyInstance;
let bankA: r.World;
let bankB: r.World;

const PAYLOADS = [
  "' OR '1'='1",
  "'; DROP TABLE users; --",
  '1) UNION SELECT email FROM users --',
  "x' AND pg_sleep(3) IS NULL --",
  '%',
  '_',
  '\\',
  '$1',
  '--',
  '%_%',
  "ٱ'؛ drop table users",
];
const namesA = PAYLOADS.map((p) => `A ${p} end`);

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  await h.reset(dbs);
  server = await pdf.buildServer(dbs, { now: a.CLOCK });
  bankA = await r.world(dbs, 1);
  bankB = await r.world(dbs, 1);
  for (const [i, p] of PAYLOADS.entries()) {
    await r.trainee(dbs, bankA, bankA.branches[0] as string, { name: namesA[i] as string });
    await r.trainee(dbs, bankB, bankB.branches[0] as string, { name: `B ${p} end` });
  }
  await r.trainee(dbs, bankA, bankA.branches[0] as string, { name: 'plain' });
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const get = (url: string) => a.call(server, 'GET', url, bankA.adminToken);

/** Every text cell of the trainees sheet, data rows only (the header row dropped). */
async function cells(body: Buffer): Promise<string[][]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(body as unknown as ArrayBuffer);
  const ws = wb.getWorksheet('المتدربون') as ExcelJS.Worksheet;
  const out: string[][] = [];
  ws.eachRow((row, n) => {
    if (n > 1) out.push((row.values as unknown[]).slice(1).map((v) => String(v ?? '')));
  });
  return out;
}

test('FR-17: injection — q with SQL/LIKE payloads is data in both formats; only own matching rows', async () => {
  for (const p of PAYLOADS) {
    const enc = encodeURIComponent(p);
    const want = namesA.filter((n) => n.toLowerCase().includes(p.toLowerCase())).sort();
    const x = await get(`${EXPORT}?format=xlsx&q=${enc}`);
    assert.equal(x.statusCode, 200, `xlsx q=${p}`);
    const rows = await cells(x.rawPayload);
    const names = rows.map((row) => row.find((c) => c.startsWith('A ') || c === 'plain'));
    assert.deepEqual(names.sort(), want, `xlsx q=${p}: exactly the literal matches`);
    assert.ok(!rows.flat().some((c) => c.startsWith('B ')), `xlsx q=${p}: another bank's row`);
    const f = await get(`${EXPORT}?format=pdf&q=${enc}`);
    assert.equal(f.statusCode, 200, `pdf q=${p}`);
    assert.equal(f.headers['content-type'], 'application/pdf');
  }
  // A control character (null byte) is not text a search can hold: refused by the schema.
  assert.equal((await get(`${EXPORT}?format=xlsx&q=%00`)).statusCode, 422);
  assert.equal((await get(`${EXPORT}?format=pdf&q=a%00b`)).statusCode, 422);
});

test('FR-17: injection — every other export parameter with the payloads → 422 before SQL; nothing changed', async () => {
  const users = await h.countRows(dbs, 'users');
  const audit = await h.countRows(dbs, 'audit_log');
  for (const p of PAYLOADS) {
    const enc = encodeURIComponent(p);
    for (const format of ['xlsx', 'pdf']) {
      for (const [param, extra] of [
        ['branch', ''],
        ['from', '&to=2026-06-30'],
        ['to', '&from=2026-06-01'],
        ['sort', ''],
        ['dir', ''],
        [`x${enc}`, ''],
      ] as const) {
        const res = await get(`${EXPORT}?format=${format}&${param}=${enc}${extra}`);
        assert.equal(res.statusCode, 422, `${format} ${param}=${p}`);
      }
    }
    assert.equal((await get(`${EXPORT}?format=${enc}`)).statusCode, 422, `format=${p}`);
  }
  assert.equal(await h.countRows(dbs, 'users'), users, 'no user row added or removed');
  assert.equal(await h.countRows(dbs, 'audit_log'), audit, 'a refused export is not audited');
  // Bank B is untouched and its admin still sees exactly its own trainees.
  const b = await a.call(server, 'GET', `${EXPORT}?format=xlsx`, bankB.adminToken);
  assert.equal((await cells(b.rawPayload)).length, PAYLOADS.length);
});
