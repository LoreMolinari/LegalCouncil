import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), 'smoke-first-run.sh');
const directory = mkdtempSync(join(tmpdir(), 'lc smoke-isolation-'));

try {
  const callerHome = join(directory, 'caller-home');
  const gate = join(directory, 'never-released');
  const result = spawnSync('bash', [script], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      HOME: callerHome,
      TMPDIR: directory,
      LC_MOCK_TEST_GATE: gate,
      LC_MOCK_FAIL_AT: '1',
      LC_MOCK_INTERRUPT_AFTER_TURN: '1',
      LC_CONFIG_DEFAULT_PROVIDER: 'openai',
      LC_CONFIG_DEFAULT_MODEL: 'invalid-model',
      LC_CONFIG_GLOBAL_BUDGET_USD: '0.000001',
      LC_CONFIG_MAX_CONCURRENCY: 'invalid',
      LC_CONFIG_LITELLM_BASE_URL: 'invalid',
      LEGAL_COUNCIL_MODEL: 'invalid-model',
      NODE_OPTIONS: '--require=/nonexistent/smoke-preload.cjs',
      NODE_PATH: '/nonexistent/smoke-modules',
      OPENAI_API_KEY: 'unused-test-key',
      ANTHROPIC_API_KEY: 'unused-test-key',
      LITELLM_API_KEY: 'unused-test-key',
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(
    result.stdout,
    /Smoke test passed \(seeded civil and penal mock runs, transcript, insights and export; no network\)/,
  );
  for (const label of [
    'seed the demo in a fresh HOME',
    'verify seeded civil and penal cases',
    'select offline mock provider',
    'launch the seeded civil run',
    'verify simulated sentenza',
    'verify transcript',
    'verify insights reference the run',
    'launch the seeded penal run',
    'verify penal sentenza',
    'verify penal document attribution',
    'verify no network attempts',
  ]) {
    assert.ok(result.stdout.includes(`→ ${label}`), `Missing step: ${label}`);
  }
  assert.deepEqual(readdirSync(directory), []);
  process.stdout.write('Smoke isolation regression passed.\n');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
