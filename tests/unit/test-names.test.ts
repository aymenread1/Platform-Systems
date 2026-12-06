// Gate cycle 2 L1 (CLAUDE.md «كل اختبار يذكر رقم المتطلب في اسمه»): every named test declaration
// (test / it / describe, with Playwright's modifiers) under tests/unit, tests/integration and
// tests/e2e names the FR-nn or NFR-nn it verifies. A task, assumption or ADR id may follow in
// brackets, e.g. `FR-18 (A-03): …`, but never stands alone. Hooks have no name and are not counted.
// Delta L5: every cited id must exist in docs/SRS.md, and QUALITY(أ) stands in for an id only in
// the files of QUALITY_FILES.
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
const REQ_ID = /\b(?:FR|NFR)-\d{2}\b/g;
const QUALITY = 'QUALITY(أ)';
/**
 * The only files whose tests may cite QUALITY(أ) instead of an FR/NFR: the maintainability and
 * repository guards that enforce docs/QUALITY.md table (أ) and CLAUDE.md rules 1 and 3 (length
 * limits, unhandled errors, this scan, no secret in CI), which have no FR/NFR of their own.
 */
const QUALITY_FILES = new Set([
  'tests/unit/check-length.test.ts',
  'tests/unit/ci-secrets.test.ts',
  'tests/unit/fail-on-unhandled.test.ts',
  'tests/unit/gitleaks-config.test.ts',
  'tests/unit/test-names.test.ts',
]);

/** Every FR-nn heading and NFR-nn table row of docs/SRS.md. O(SRS). */
function srsIds(srs: string): Set<string> {
  return new Set(
    [...srs.matchAll(/^(?:### (FR-\d{2})|\| (NFR-\d{2}) )/gm)].map((m) => m[1] ?? m[2] ?? ''),
  );
}
const SRS_IDS = srsIds(readFileSync(path.join(ROOT, 'docs/SRS.md'), 'utf8'));

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return files(p);
    return TEST_FILE.test(e.name) ? [p] : [];
  });
}

/**
 * Declarations of `source` whose name cites no known FR-nn / NFR-nn (QUALITY(أ) counts only when
 * `qualityOk`), or cites an id missing from `known`, as `line: name`. O(source).
 */
function unnamed(source: string, qualityOk: boolean, known: Set<string> = SRS_IDS): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(DECL)) {
    const name = m[2] ?? '';
    const ids = [...name.matchAll(REQ_ID)].map((x) => x[0]);
    const tagged = ids.length > 0 || (qualityOk && name.includes(QUALITY));
    if (!tagged || ids.some((id) => !known.has(id))) {
      out.push(`${source.slice(0, m.index).split('\n').length}: ${name}`);
    }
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
  assert.deepEqual(unnamed(src, false), [
    '4: T-00: infrastructure only',
    '5: NFR: no number',
    '7: FR-1: one digit',
  ]);
});

test('QUALITY(أ) (delta L5): an id missing from the SRS is refused; QUALITY(أ) only in allowed files', () => {
  const src = [
    "TEST('FR-26: no such requirement', () => {});",
    "TEST('NFR-14: no such requirement', () => {});",
    "TEST('FR-02/FR-99: one id unknown', () => {});",
    "TEST('QUALITY(أ): a guard', () => {});",
    "TEST('FR-02: known', () => {});",
  ]
    .join('\n')
    .replace(/TEST/g, 'test');
  const bad = ['1: FR-26: no such requirement', '2: NFR-14: no such requirement'];
  bad.push('3: FR-02/FR-99: one id unknown');
  assert.deepEqual(unnamed(src, true), bad);
  assert.deepEqual(unnamed(src, false), [...bad, `4: ${QUALITY}: a guard`]);
  assert.equal(SRS_IDS.size, 25 + 13, 'FR-01..FR-25 and NFR-01..NFR-13 read from docs/SRS.md');
});

test('QUALITY(أ) (gate L1): every test declaration in unit, integration and e2e names its FR/NFR', () => {
  const missing: string[] = [];
  let scanned = 0;
  for (const dir of DIRS) {
    for (const file of files(path.join(ROOT, dir))) {
      const rel = path.relative(ROOT, file).split(path.sep).join('/');
      const source = readFileSync(file, 'utf8');
      scanned += [...source.matchAll(DECL)].length;
      for (const x of unnamed(source, QUALITY_FILES.has(rel))) missing.push(`${rel}:${x}`);
    }
  }
  assert.ok(scanned > 1000, `${scanned} declarations scanned`);
  assert.deepEqual(missing, []);
});
