import { defineConfig, devices } from '@playwright/test';
import { applyTestEnvironment, testEnvironment } from './scripts/test-environment.mts';

// testEnvironment() already declares the lane's isolated LOCAL WebAuthn
// configuration and synthetic approval roots. They live there rather than here
// because scripts/test-db.ts spawns `next start` with an environment rebuilt from
// testEnvironment() alone: values added only to this config never reach the
// server under test, and a ceremony would then fail closed with a 503.
const env = testEnvironment();
applyTestEnvironment(env);
export default defineConfig({
  testDir: './tests/browser',
  outputDir: 'test-results/browser',
  fullyParallel: false,
  workers: 1,
  timeout: 90000,
  expect: { timeout: 15000 },
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: { baseURL: 'http://localhost:3100', trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1600, height: 1000 } } }],
  webServer: {
    command: 'node node_modules/tsx/dist/cli.mjs scripts/test-db.ts server-quotes',
    url: 'http://localhost:3100/login',
    reuseExistingServer: false,
    timeout: 120000,
    env,
  },
});
