import { defineConfig, devices } from '@playwright/test';
import { requireIsolation } from './e2e-live/require-isolation';

requireIsolation();
const port = Number(process.env.LC_LIVE_PORT ?? 17411);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('LC_LIVE_PORT must be a valid TCP port');
}
const baseURL = `http://127.0.0.1:${port}`;
const gateDir = process.env.LC_LIVE_GATE_DIR!;

export default defineConfig({
  testDir: './e2e-live',
  testMatch: '*.spec.ts',
  testIgnore: ['fault.spec.ts', 'checkpoint.spec.ts', 'restart.spec.ts'],
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 30_000 },
  reporter: 'list',
  globalTeardown: './e2e-live/global-teardown.ts',
  use: {
    baseURL,
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
    serviceWorkers: 'block',
    viewport: { width: 1280, height: 800 },
  },
  webServer: {
    command: 'node e2e-live/server.mjs',
    env: { LC_LIVE_GATE_DIR: gateDir, LC_LIVE_GATE_POINTER: process.env.LC_LIVE_GATE_POINTER },
    url: `${baseURL}/api/v1/health`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
