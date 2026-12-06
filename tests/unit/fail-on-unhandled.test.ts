// FIX-10 (QUALITY أ: zero unhandled errors or rejected promises). Proves that the test-runner
// guard (tests/setup/fail-on-unhandled.ts) fails a run on a deliberate unhandled rejection or
// uncaught exception — also one fired after its test ended — and that the server's handler
// (apps/server/src/fatal.ts, RUNBOOK §10) logs it at fatal with safe fields only and exits with 1.
// The deliberate failures run in child processes, so this run itself stays clean.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { installFatalHandlers } from '../../apps/server/src/fatal.ts';
import { MARKER } from '../setup/fail-on-unhandled.ts';

const root = path.resolve(import.meta.dirname, '../..');
const guard = pathToFileURL(path.join(root, 'tests/setup/fail-on-unhandled.ts')).href;
const dir = mkdtempSync(path.join(tmpdir(), 'beh-unhandled-'));
after(() => rmSync(dir, { recursive: true, force: true }));

// Without NODE_TEST_CONTEXT, so a child `node --test` runs its file instead of deferring to us.
const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
function run(args: string[]) {
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000, env });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
function script(name: string, body: string): string {
  const file = path.join(dir, name);
  writeFileSync(file, body);
  return file;
}

const CASES = [
  ['unhandledRejection', "Promise.reject(new Error('deliberate rejection'));"],
  ['uncaughtException', "setTimeout(() => { throw new Error('deliberate throw'); }, 5);"],
] as const;

test('QUALITY(أ) (FIX-10): the guard fails a plain process on a deliberate unhandled event; clean exits 0', () => {
  for (const [kind, body] of CASES) {
    const r = run(['--import', guard, script(`${kind}.mjs`, body)]);
    assert.equal(r.code, 1, r.out);
    assert.ok(r.out.includes(`${MARKER} ${kind}`), r.out);
  }
  const clean = run(['--import', guard, script('clean.mjs', 'await Promise.resolve(1);')]);
  assert.equal(clean.code, 0, clean.out);
  assert.ok(!clean.out.includes(MARKER));
});

test('QUALITY(أ) (FIX-10): under node --test, a rejection after the test ended fails the file', () => {
  for (const [kind, body] of CASES) {
    const file = script(
      `late-${kind}.test.mjs`,
      `import { test } from 'node:test';\ntest('passes, then leaves a ${kind}', () => {\n  setTimeout(() => { ${body} }, 20);\n});\n`,
    );
    const r = run(['--import', guard, '--test', file]);
    assert.notEqual(r.code, 0, r.out);
    assert.ok(r.out.includes(`${MARKER} ${kind}`), r.out);
  }
  const ok = script('ok.test.mjs', "import { test } from 'node:test';\ntest('fine', () => {});\n");
  assert.equal(run(['--import', guard, '--test', ok]).code, 0);
});

test('QUALITY(أ) (FIX-10): every unit/integration test script loads the guard, and so does this process', () => {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };
  for (const name of ['test', 'test:cov']) {
    assert.ok(
      pkg.scripts[name]?.includes('--import ./tests/setup/fail-on-unhandled.ts'),
      `${name}: ${pkg.scripts[name]}`,
    );
  }
  // node --test hands --import to each test file's process: this one has the guard too.
  assert.ok(
    process.execArgv.some((a) => a.includes('fail-on-unhandled')),
    String(process.execArgv),
  );
});

function fakeProcess() {
  const listeners = new Map<string, (err: unknown) => void>();
  const logged: Array<{ obj: object; msg: string }> = [];
  const exits: number[] = [];
  installFatalHandlers({
    on: (event, listener) => listeners.set(event, listener),
    log: { fatal: (obj, msg) => logged.push({ obj, msg }) },
    exit: (code) => exits.push(code),
  });
  return { listeners, logged, exits };
}

test('QUALITY(أ) (FIX-10): the server logs an unhandled event once, safe fields only, and exits with 1', () => {
  for (const kind of ['unhandledRejection', 'uncaughtException'] as const) {
    const p = fakeProcess();
    assert.deepEqual([...p.listeners.keys()].sort(), ['uncaughtException', 'unhandledRejection']);
    const err = Object.assign(new Error('boom'), {
      code: '23505',
      detail: 'Key (email)=(a@b.sa)',
      parameters: ['a@b.sa'],
    });
    p.listeners.get(kind)?.(err);
    p.listeners.get(kind)?.(new Error('second')); // while exiting: ignored
    assert.deepEqual(p.exits, [1]);
    assert.equal(p.logged.length, 1);
    const line = JSON.stringify(p.logged[0]);
    assert.ok(line.includes('boom') && line.includes('23505') && line.includes(kind), line);
    assert.ok(!line.includes('a@b.sa'), 'no detail or parameters in the log');
  }
  const p = fakeProcess();
  p.listeners.get('unhandledRejection')?.('a string reason');
  assert.deepEqual(p.exits, [1]);
  assert.match(JSON.stringify(p.logged[0]), /"type":"string"/);
});

test('QUALITY(أ) (FIX-10): a real process with the server handler exits 1 on a deliberate rejection', () => {
  const fatal = pathToFileURL(path.join(root, 'apps/server/src/fatal.ts')).href;
  const file = script(
    'server-like.mjs',
    `import { installFatalHandlers } from ${JSON.stringify(fatal)};
installFatalHandlers({
  on: (e, l) => process.on(e, l),
  log: { fatal: (o, m) => console.error(JSON.stringify({ level: 'fatal', ...o, msg: m })) },
  exit: (c) => process.exit(c),
});
Promise.reject(new Error('deliberate'));
setTimeout(() => console.log('still running'), 2000);
`,
  );
  const r = run([file]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /"level":"fatal".*"kind":"unhandledRejection".*fatal: exiting/);
  assert.ok(!r.out.includes('still running'));
});
