// Gate cycle 2 L1 (CLAUDE.md «كل اختبار يذكر رقم المتطلب في اسمه»): every named test declaration
// (test / it / describe, with Playwright's modifiers) under tests/unit, tests/integration and
// tests/e2e names the FR-nn or NFR-nn it verifies. A task, assumption or ADR id may follow in
// brackets, e.g. `FR-18 (A-03): …`, but never stands alone. Hooks have no name and are not counted.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DIRS = ['tests/unit', 'tests/integration', 'tests/e2e'];
const TEST_FILE = /\.(?:test|spec)\.ts$/;
/** A declaration and its name: the first string argument (quote, template or double quote). */
const DECL =
  /(?<![\w.])(?:test|it|describe)(?:\.(?:describe|only|serial|parallel|fixme|slow))*\(\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
// QUALITY(أ) tags the maintainability guards (length limits, unhandled errors, this scan), which
// enforce docs/QUALITY.md table (أ) and have no FR/NFR of their own.
const REQ = /\b(?:FR|NFR)-\d{2}\b|QUALITY\(أ\)/;

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return files(p);
    return TEST_FILE.test(e.name) ? [p] : [];
  });
}

/** Declarations of `source` whose name cites no FR-nn / NFR-nn, as `line: name`. O(source). */
function unnamed(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(DECL)) {
    const name = m[2] ?? '';
    if (!REQ.test(name)) out.push(`${source.slice(0, m.index).split('\n').length}: ${name}`);
  }
  return out;
}

test('QUALITY(أ) (gate L1): the scanner finds declarations and refuses names without an FR/NFR id', () => {
  // Written with TEST / IT so this file's own scan does not count the fixture.
  const src = [
    "TEST('FR-08: score 34.5 rounds to 35 → B1', () => {});",
    'TEST(`NFR-11: a template name`, () => {});',
    "TEST.describe('FR-13 (T-06): phrases', () => {});",
    "TEST('T-00: infrastructure only', () => {});",
    "IT('NFR: no number', () => {});",
    'TEST.beforeAll(async () => {});',
    "TEST('FR-1: one digit', () => {});",
  ]
    .join('\n')
    .replace(/TEST/g, 'test')
    .replace(/IT(?=\()/g, 'it');
  assert.deepEqual(unnamed(src), [
    '4: T-00: infrastructure only',
    '5: NFR: no number',
    '7: FR-1: one digit',
  ]);
});

test('QUALITY(أ) (gate L1): every test declaration in unit, integration and e2e names its FR/NFR', () => {
  const missing: string[] = [];
  let scanned = 0;
  for (const dir of DIRS) {
    for (const file of files(path.join(ROOT, dir))) {
      const source = readFileSync(file, 'utf8');
      scanned += [...source.matchAll(DECL)].length;
      for (const x of unnamed(source)) missing.push(`${path.relative(ROOT, file)}:${x}`);
    }
  }
  assert.ok(scanned > 1000, `${scanned} declarations scanned`);
  assert.deepEqual(missing, []);
});
