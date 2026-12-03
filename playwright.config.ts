import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig, type Project } from '@playwright/test';

if (existsSync('.env')) process.loadEnvFile('.env');

const port = 3101;
/** tests/e2e/tls-proxy.ts: HTTPS in front of the server, for WebKit (see that file). */
const tlsPort = 3443;

// FIX-10 / QUALITY (أ) compatibility: the last two versions of Chrome, Edge, Safari and Firefox.
// Chromium runs every spec; Firefox and WebKit (Safari's engine) run every spec except the
// certificate reference image, which is the server's own Chromium rendering of the PDF page and
// not something a user's browser draws. Edge (branded Chromium, channel 'msedge') runs when it is
// installed on this machine; otherwise it is listed as skipped by tests/e2e/run-all.ts.
// The specs share one seeded database and one server's in-memory limits, so `npm run test:e2e`
// (tests/e2e/run-all.ts) runs each project in its own `playwright test --project` invocation:
// a fresh global setup (database reset and seed) and a fresh server for every browser.
const EDGE_PATHS = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/opt/microsoft/msedge/msedge',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];
export const edgeInstalled = EDGE_PATHS.some((p) => existsSync(p));
const notChromium = { testIgnore: /certificate\.spec\.ts/ };
// WebKit on Windows cancels every download whose temporary file lies under a path with non-ASCII
// characters (this repository's folder name is Arabic): its artifacts go to an ASCII temp folder.
const webkitOut = /^[\x20-\x7e]*$/.test(process.cwd())
  ? {}
  : { outputDir: join(tmpdir(), 'beh-e2e-webkit') };
const projects: Project[] = [
  { name: 'chromium', use: { browserName: 'chromium' } },
  { name: 'firefox', use: { browserName: 'firefox' }, ...notChromium },
  {
    name: 'webkit',
    use: {
      browserName: 'webkit',
      baseURL: `https://localhost:${tlsPort}`,
      ignoreHTTPSErrors: true,
    },
    ...notChromium,
    ...webkitOut,
  },
];
if (edgeInstalled) {
  projects.push({
    name: 'msedge',
    use: { browserName: 'chromium', channel: 'msedge' },
    ...notChromium,
  });
}

export default defineConfig({
  testDir: 'tests/e2e',
  globalSetup: './tests/e2e/global-setup.ts',
  reporter: 'list',
  // Reference images beside the specs, one per OS (font rasterisation differs between systems).
  snapshotPathTemplate: '{testDir}/__screenshots__/{testFileName}/{arg}-{platform}{ext}',
  use: { baseURL: `http://localhost:${port}` },
  projects,
  webServer: [
    {
      command: 'node apps/server/src/server.ts',
      url: `http://localhost:${port}/api/v1/health`,
      env: {
        NODE_ENV: 'production',
        PORT: String(port),
        DATABASE_URL: process.env.TEST_DATABASE_URL ?? '',
        // The browsers' own origins (HTTP, and HTTPS through the proxy for WebKit), so the CSRF
        // check lets their sign-in POSTs through. The first is the certificates' public base URL.
        APP_ORIGIN: `http://localhost:${port},https://localhost:${tlsPort}`,
        // The browser connects from loopback; trusting it lets each test present its own client
        // address (x-forwarded-for, see support.ts), so the 20-per-IP sign-in limit (FR-01) is not
        // shared by the whole suite as it grows.
        TRUST_PROXY: '127.0.0.1,::1',
      },
      reuseExistingServer: false,
    },
    {
      command: `node tests/e2e/tls-proxy.ts ${tlsPort} ${port}`,
      url: `https://localhost:${tlsPort}/api/v1/health`,
      ignoreHTTPSErrors: true,
      reuseExistingServer: false,
    },
  ],
});
