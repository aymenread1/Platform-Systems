import { existsSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

if (existsSync('.env')) process.loadEnvFile('.env');

const port = 3101;

export default defineConfig({
  testDir: 'tests/e2e',
  globalSetup: './tests/e2e/global-setup.ts',
  reporter: 'list',
  // Reference images beside the specs, one per OS (font rasterisation differs between systems).
  snapshotPathTemplate: '{testDir}/__screenshots__/{testFileName}/{arg}-{platform}{ext}',
  use: { baseURL: `http://localhost:${port}` },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: {
    command: 'node apps/server/src/server.ts',
    url: `http://localhost:${port}/api/v1/health`,
    env: {
      NODE_ENV: 'production',
      PORT: String(port),
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? '',
      // The browser's own origin, so the CSRF check lets its sign-in POSTs through.
      APP_ORIGIN: `http://localhost:${port}`,
      // The browser connects from loopback; trusting it lets each test present its own client
      // address (x-forwarded-for, see support.ts), so the 20-per-IP sign-in limit (FR-01) is not
      // shared by the whole suite as it grows.
      TRUST_PROXY: '127.0.0.1,::1',
    },
    reuseExistingServer: false,
  },
});
