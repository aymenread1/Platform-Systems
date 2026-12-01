// FIX-05 / gate D-27 (CLAUDE.md rule 3, NFR-09): `.env.example` holds variable names only — every
// assignment is empty, so no secret, default or placeholder lives in the repository — and it names
// every variable the server and the ops scripts read; README documents each of them.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');
const read = (p: string) => readFileSync(path.join(root, p), 'utf8');

function sources(dir: string): string[] {
  return readdirSync(path.join(root, dir), { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts'))
    .map((f) => read(path.join(dir, f)));
}

const lines = read('.env.example')
  .split(/\r?\n/)
  .filter((l) => l.trim() !== '' && !l.trimStart().startsWith('#'));
const names = lines.map((l) => l.split('=', 1)[0] as string);

test('FR-01/NFR-09: .env.example lines are NAME= with no value at all', () => {
  assert.ok(lines.length >= 20, `${lines.length} variables`);
  for (const line of lines) assert.match(line, /^[A-Z][A-Z0-9_]*=$/, line);
  assert.equal(new Set(names).size, names.length, 'no duplicate names');
});

test('FR-01/NFR-09: .env.example names every variable the server and ops scripts read', () => {
  const used = new Set<string>();
  for (const src of [...sources('apps/server/src'), ...sources('scripts')]) {
    for (const m of src.matchAll(
      /process\.env\.([A-Z][A-Z0-9_]*)|required\('([A-Z][A-Z0-9_]*)'\)/g,
    )) {
      used.add((m[1] ?? m[2]) as string);
    }
  }
  used.delete('NODE_ENV'); // set by the platform, documented in RUNBOOK §3
  assert.ok(used.has('HOST') && used.has('DATABASE_URL'));
  assert.deepEqual(
    [...used].filter((n) => !names.includes(n)),
    [],
  );
});

test('FR-01/NFR-09: README documents every variable of .env.example', () => {
  const readme = read('README.md');
  assert.deepEqual(
    names.filter((n) => !readme.includes(`\`${n}\``)),
    [],
  );
});
