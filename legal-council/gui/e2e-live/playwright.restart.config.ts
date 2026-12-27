import { defineConfig, devices } from '@playwright/test';
import { requireIsolation } from './require-isolation';

requireIsolation();
export default defineConfig({
  testDir: '.',
  testMatch: 'restart.spec.ts',
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 30_000 },
  reporter: 'list',
  use: {
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
    serviceWorkers: 'block',
    viewport: { width: 1280, height: 800 },
  },
});
