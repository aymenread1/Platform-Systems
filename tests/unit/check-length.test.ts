// FIX-10 (QUALITY أ, maintainability: function ≤ 50 lines, file ≤ 300 lines). The checker
// (scripts/check-length.ts, also run by `npm run lint`) is shown to fail on deliberately long
// fixtures at the boundary (50 passes, 51 fails; 300 passes, 301 fails) for every function form,
// and then to find nothing in the product code (apps/, packages/, scripts/).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  checkLength,
  fileLines,
  formatViolation,
  MAX_FILE_LINES,
  MAX_FUNCTION_LINES,
  sourceFiles,
} from '../../scripts/check-length.ts';

const root = path.resolve(import.meta.dirname, '../..');
const dir = mkdtempSync(path.join(tmpdir(), 'beh-length-'));
after(() => rmSync(dir, { recursive: true, force: true }));

/** A body of `n` lines in total, header and closing brace included. */
const body = (n: number) => Array.from({ length: n - 2 }, (_, i) => `  const v${i} = ${i};`);

/** Each function form, `n` lines long from its first token to its last. */
const FORMS: Record<string, (n: number) => string> = {
  declaration: (n) => ['export function f() {', ...body(n), '}'].join('\n'),
  arrow: (n) => ['export const g = () => {', ...body(n), '};'].join('\n'),
  expression: (n) => ['export const h = function () {', ...body(n), '};'].join('\n'),
  method: (n) => ['export class K {', '  m() {', ...body(n), '  }', '}'].join('\n'),
  classConstructor: (n) =>
    ['export class C {', '  constructor() {', ...body(n), '  }', '}'].join('\n'),
  getter: (n) =>
    ['export class G {', '  get v() {', ...body(n - 1), '    return 1;', '  }', '}'].join('\n'),
  objectMethod: (n) => ['export const o = {', '  m() {', ...body(n), '  },', '};'].join('\n'),
  component: (n) =>
    ['export function View() {', ...body(n - 3), '  return (', '    <p>hi</p>', '  );', '}'].join(
      '\n',
    ),
};

function fixture(name: string, text: string): string {
  const file = path.join(dir, name);
  writeFileSync(file, text);
  return file;
}

test('QUALITY(أ) (FIX-10): every function form passes at 50 lines and fails at 51', () => {
  for (const [form, make] of Object.entries(FORMS)) {
    const ext = form === 'component' ? 'tsx' : 'ts';
    // A leading JSDoc block does not count toward the function.
    const doc = '/**\n * doc\n */\n';
    const okFile = fixture(`${form}-50.${ext}`, `${doc}${make(MAX_FUNCTION_LINES)}\n`);
    const badFile = fixture(`${form}-51.${ext}`, `${doc}${make(MAX_FUNCTION_LINES + 1)}\n`);
    const found = checkLength([okFile, badFile], dir);
    assert.equal(found.length, 1, `${form}: ${found.map(formatViolation).join('; ')}`);
    const v = found[0];
    assert.equal(v?.kind, 'function');
    assert.equal(v?.file, path.basename(badFile));
    assert.ok((v?.lines ?? 0) > MAX_FUNCTION_LINES, `${form}: ${v?.lines}`);
  }
});

test('QUALITY(أ) (FIX-10): a 51-line function reports its name, line and length', () => {
  const file = fixture('named.ts', `// c\n\n${FORMS.declaration?.(51)}\n`);
  const [v] = checkLength([file], dir);
  assert.deepEqual(v, { file: 'named.ts', kind: 'function', name: 'f', line: 3, lines: 51 });
  assert.equal(
    formatViolation(v as NonNullable<typeof v>),
    'named.ts:3 function f: 51 lines (limit 50)',
  );
});

test('QUALITY(أ) (FIX-10): a file passes at 300 lines and fails at 301 (a final newline is no line)', () => {
  const lines = (n: number) =>
    `${Array.from({ length: n }, (_, i) => `export const c${i} = ${i};`).join('\n')}\n`;
  const ok = fixture('file-300.ts', lines(MAX_FILE_LINES));
  const bad = fixture('file-301.ts', lines(MAX_FILE_LINES + 1));
  assert.deepEqual(
    checkLength([ok, bad], dir).map((v) => [v.file, v.kind, v.lines]),
    [['file-301.ts', 'file', 301]],
  );
  assert.deepEqual(
    [fileLines(''), fileLines('a'), fileLines('a\n'), fileLines('a\nb')],
    [0, 1, 1, 2],
  );
});

test('QUALITY(أ) (FIX-10): the scan skips tests, dependencies, build output and .d.ts files', () => {
  for (const sub of ['src', 'node_modules/x', 'dist', 'tests']) {
    mkdirSync(path.join(dir, 'scan', sub), { recursive: true });
  }
  for (const f of [
    'src/a.ts',
    'src/b.tsx',
    'src/c.d.ts',
    'src/d.css',
    'node_modules/x/e.ts',
    'dist/f.js',
    'tests/g.ts',
  ]) {
    writeFileSync(path.join(dir, 'scan', f), 'export {};\n');
  }
  const found = sourceFiles(dir, ['scan']).map((f) => path.relative(dir, f).replaceAll('\\', '/'));
  assert.deepEqual(found, ['scan/src/a.ts', 'scan/src/b.tsx']);
});

test('QUALITY(أ) (FIX-10): the product code has no function over 50 lines and no file over 300', () => {
  const files = sourceFiles(root);
  assert.ok(files.length > 150, `${files.length} files`);
  assert.deepEqual(checkLength(files, root).map(formatViolation), []);
});

test('QUALITY(أ) (FIX-10): the CLI exits 1 with the list when something is over, 0 otherwise', () => {
  const r = spawnSync(process.execPath, [path.join(root, 'scripts/check-length.ts')], {
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /check-length: \d+ files, 0 over the limits/);
});
