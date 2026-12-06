// T-25: `npm run test:load` — builds the web app, seeds the load data set (seed.ts, test-only),
// starts the server as in production (NODE_ENV=production, built SPA, no watch, no Docker) on the
// *_test database, runs the k6 scenarios one after another and writes each summary to docs/perf/.
//   LOAD_SCENARIOS=load,stress,spike (default) · LOAD_DURATION=30m · STRESS_DURATION=8m ·
//   SPIKE_VUS=1500 · K6=path to k6 (default: k6 on PATH) · PORT=3102
//   LOAD_SCRIPT=tests/load/k6-gate.js (T-27 soak/break) · LOAD_OUT_DIR=docs/gate/raw (default docs/perf)
//   BASE_URL=https://staging.example.sa → no build and no local server: only the seed (needs
//   LOAD_MIGRATION_DATABASE_URL and LOAD_DB_CONFIRM for that database) and k6 against BASE_URL.
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import postgres from 'postgres';
import { serverEnv } from './guards.ts';
import { SESSIONS_FILE, seedLoad } from './seed.ts';

const port = process.env.PORT || '3102';
const remote = process.env.BASE_URL;
const base = remote || `http://localhost:${port}`;
const k6 = process.env.K6 || 'k6';
const scenarios = (process.env.LOAD_SCENARIOS || 'load,stress,spike').split(',');
const script = process.env.LOAD_SCRIPT || 'tests/load/k6.js';
const outDir = process.env.LOAD_OUT_DIR || 'docs/perf';
const root = new URL('../../', import.meta.url);

/** Runs a command to its end; `shell` only for npm (a .cmd on Windows). */
function run(cmd: string, args: string[], shell = false): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = shell
      ? spawn([cmd, ...args].join(' '), { cwd: root, stdio: 'inherit', shell })
      : spawn(cmd, args, { cwd: root, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

async function startServer(): Promise<ChildProcess> {
  const server = spawn(process.execPath, ['apps/server/src/server.ts'], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'inherit'],
    // No *_MIGRATION_* variable: the server never sees the owner's credentials.
    env: serverEnv(process.env, {
      NODE_ENV: 'production',
      PORT: port,
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? '',
      APP_ORIGIN: base,
      // k6 connects from loopback and names each virtual user's address, as a proxy would.
      TRUST_PROXY: '127.0.0.1,::1',
    }),
  });
  for (let i = 0; i < 120; i++) {
    const up = await fetch(`${base}/api/v1/health`).then(
      (r) => r.ok,
      () => false,
    );
    if (up) return server;
    await new Promise((r) => setTimeout(r, 500));
  }
  server.kill();
  throw new Error('the server did not become healthy');
}

/** Every seeded session counts as just used, so none idles out between scenarios (FR-02). */
async function refreshSessions(): Promise<void> {
  const url = process.env.LOAD_MIGRATION_DATABASE_URL || process.env.TEST_MIGRATION_DATABASE_URL;
  const owner = postgres(url ?? '', { onnotice: () => undefined });
  await owner.begin(async (tx) => {
    await tx`alter table sessions no force row level security`;
    await tx`update sessions set last_seen_at = now(), expires_at = now() + interval '12 hours'`;
    await tx`alter table sessions force row level security`;
  });
  await owner.end();
}

if (!remote && (await run('npm', ['run', 'build'], true)) !== 0) throw new Error('build failed');
let server: ChildProcess | null = null;
let failed = 0;
try {
  console.log('seeded', await seedLoad());
  server = remote ? null : await startServer();
  await mkdir(new URL(`${outDir}/`, root), { recursive: true });
  for (const name of scenarios) {
    await refreshSessions();
    const out = `${outDir}/k6-${name}.json`;
    const code = await run(k6, [
      'run',
      '-e',
      `SCENARIO=${name}`,
      '-e',
      `BASE_URL=${base}`,
      '--summary-export',
      out,
      script,
    ]);
    console.log(`k6 ${name}: exit ${code} → ${out}`);
    if (code !== 0) failed += 1;
  }
} finally {
  server?.kill();
  // The seeded session tokens are live credentials of the test database: never left behind.
  await rm(SESSIONS_FILE, { force: true });
}
process.exitCode = failed ? 1 : 0;
