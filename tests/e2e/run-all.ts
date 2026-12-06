// FIX-10: `npm run test:e2e` — every browser project of playwright.config.ts (Chromium, Firefox,
// WebKit, and Edge where installed), each in its own `playwright test --project` run, so each gets
// a fresh global setup (database reset and seed) and a fresh server (in-memory limits). Extra
// arguments go to every run (`npm run test:e2e -- sign-in`); with `--project` only that run is made.
// Exit code 0 only when every project passed. Prints one summary line per project.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import config, { edgeInstalled } from '../../playwright.config.ts';

const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
const args = process.argv.slice(2);
const names = (config.projects ?? []).map((p) => p.name as string);
const chosen = args.some((a) => a.startsWith('--project')) ? [null] : names;

const results: string[] = [];
let failed = 0;
for (const name of chosen) {
  const project = name ? [`--project=${name}`] : [];
  // WebKit workers each take ~1 GB; more than 2 ran this 8 GB machine out of memory (FIX-28).
  if (name === 'webkit' && !args.some((a) => a.startsWith('--workers')))
    project.push('--workers=2');
  console.log(`\n=== playwright test ${[...project, ...args].join(' ')}`);
  const r = spawnSync(process.execPath, [cli, 'test', ...project, ...args], { stdio: 'inherit' });
  const ok = r.status === 0;
  if (!ok) failed++;
  results.push(`${name ?? args.join(' ')}: ${ok ? 'passed' : `FAILED (exit ${r.status})`}`);
}
if (!edgeInstalled && chosen[0] !== null) results.push('msedge: not installed here (not run)');
console.log(`\n=== e2e summary\n${results.join('\n')}`);
process.exitCode = failed === 0 ? 0 : 1;
