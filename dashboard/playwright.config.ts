import { defineConfig, devices } from '@playwright/test';

/**
 * Dashboard E2E (CC-002): a real browser against the real UAS API server
 * (e2e/server.ts) serving the built dashboard. Run `npm run e2e`.
 */
export default defineConfig({
  testDir: 'e2e',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:4799',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  // The real UAS API server + built dashboard, started in the runner process.
  globalSetup: './e2e/server.ts',
});
