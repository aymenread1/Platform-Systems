// FIX-10 (QUALITY أ, maintainability): every function ≤ 50 lines and every file ≤ 300 lines in
// the product code (apps/, packages/, scripts/; tests/ excluded).
//   node scripts/check-length.ts [dir…]     exit 0 when nothing is over, 1 with the list otherwise
// (default dirs: apps packages scripts, relative to the repository root)
// Functions are found with the TypeScript compiler API (typescript/unstable/sync, the TS 7 API):
// every function declaration, function expression, arrow function, method, constructor and
// accessor. A function's length is the lines from its first token (leading comments and JSDoc
// excluded) to its last, both included; an inner function counts toward its outer one too. A
// file's length is its number of lines. The files are handed to the compiler through a virtual
// tsconfig, so no file is written and scripts/ needs no tsconfig of its own.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Node } from 'typescript/unstable/ast';
import {
  isArrowFunction,
  isConstructorDeclaration,
  isFunctionDeclaration,
  isFunctionExpression,
  isGetAccessorDeclaration,
  isMethodDeclaration,
  isSetAccessorDeclaration,
} from 'typescript/unstable/ast/is';
import { API } from 'typescript/unstable/sync';

export const MAX_FUNCTION_LINES = 50;
export const MAX_FILE_LINES = 300;
export const SCANNED_DIRS = ['apps', 'packages', 'scripts'];
const SOURCE = /\.(ts|tsx|mts|js|mjs)$/;
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'coverage', 'tests']);

export interface Violation {
  file: string;
  kind: 'file' | 'function';
  name: string;
  line: number;
  lines: number;
}

/** Source files under `dirs` (relative to `root`), skipping dependencies and build output. */
export function sourceFiles(root: string, dirs: readonly string[] = SCANNED_DIRS): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(path);
      } else if (SOURCE.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(path);
    }
  };
  for (const d of dirs) walk(resolve(root, d));
  return out.sort();
}

const isFunctionLike = (n: Node) =>
  isFunctionDeclaration(n) ||
  isFunctionExpression(n) ||
  isArrowFunction(n) ||
  isMethodDeclaration(n) ||
  isConstructorDeclaration(n) ||
  isGetAccessorDeclaration(n) ||
  isSetAccessorDeclaration(n);

/** 1-based line of `pos` in a text whose line starts are `starts`. O(log lines). */
function lineOf(starts: readonly number[], pos: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] as number) <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** A readable name for a function node: its own name, or the variable/property it is bound to. */
function nameOf(node: Node, text: string): string {
  const own = (node as { name?: Node }).name;
  if (own) return text.slice(own.getStart(), own.end);
  const parent = node.parent as (Node & { name?: Node }) | undefined;
  if (parent?.name) return text.slice(parent.name.getStart(), parent.name.end);
  return '(anonymous)';
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

/** Lines in a file: a final newline does not open another line. */
export const fileLines = (text: string): number =>
  text.length === 0 ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);

/** Every function over `MAX_FUNCTION_LINES` in one parsed file. */
function longFunctions(root: Node, text: string, file: string): Violation[] {
  const starts = lineStarts(text);
  const out: Violation[] = [];
  const visit = (node: Node): void => {
    if (isFunctionLike(node)) {
      const line = lineOf(starts, node.getStart());
      const lines = lineOf(starts, Math.max(node.end - 1, node.getStart())) - line + 1;
      if (lines > MAX_FUNCTION_LINES)
        out.push({ file, kind: 'function', name: nameOf(node, text), line, lines });
    }
    node.forEachChild(visit);
  };
  root.forEachChild(visit);
  return out;
}

/** Every file and function over the limits among `files` (absolute paths). */
export function checkLength(files: readonly string[], root: string): Violation[] {
  const config = resolve(root, '__check-length.tsconfig.json');
  const configText = JSON.stringify({
    compilerOptions: { allowJs: true, noResolve: true, noLib: true, types: [], jsx: 'preserve' },
    files: files.map((f) => resolve(f)),
  });
  const api = new API({
    cwd: root,
    fs: { readFile: (name) => (resolve(name) === config ? configText : undefined) },
  });
  try {
    const project = api.updateSnapshot({ openProjects: [config] }).getProjects()[0];
    if (!project) throw new Error('check-length: the compiler opened no project');
    const out: Violation[] = [];
    for (const f of files) {
      const rel = relative(root, f).replaceAll('\\', '/');
      const text = readFileSync(f, 'utf8');
      const total = fileLines(text);
      if (total > MAX_FILE_LINES)
        out.push({ file: rel, kind: 'file', name: rel, line: 1, lines: total });
      const sf = project.program.getSourceFile(resolve(f));
      if (!sf) throw new Error(`check-length: the compiler did not parse ${rel}`);
      out.push(...longFunctions(sf, text, rel));
    }
    return out;
  } finally {
    api.close();
  }
}

export function formatViolation(v: Violation): string {
  const limit = v.kind === 'file' ? MAX_FILE_LINES : MAX_FUNCTION_LINES;
  return `${v.file}:${v.line} ${v.kind} ${v.name}: ${v.lines} lines (limit ${limit})`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const dirs = process.argv.slice(2);
  const files = sourceFiles(root, dirs.length > 0 ? dirs : SCANNED_DIRS);
  const found = checkLength(files, root);
  for (const v of found) console.error(formatViolation(v));
  console.log(`check-length: ${files.length} files, ${found.length} over the limits`);
  process.exitCode = found.length === 0 ? 0 : 1;
}
