import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), 'smoke-first-run.sh');

// The offline preload the smoke script writes must refuse UDP and DNS as well as TCP and fetch.
const preloadHome = mkdtempSync(join(tmpdir(), 'lc-smoke-preload-'));
try {
  const preload = /cat >"\$SMOKE_HOME\/offline\.cjs" <<'EOF'\n([\s\S]*?)\nEOF\n/.exec(
    readFileSync(script, 'utf8'),
  )?.[1];
  assert.ok(preload, 'smoke script writes an offline preload');
  writeFileSync(join(preloadHome, 'offline.cjs'), preload);
  const program = `
    const assert = require('node:assert/strict');
    const dgram = require('node:dgram');
    const dns = require('node:dns');
    const udp = dgram.createSocket('udp4');
    assert.throws(() => udp.send(Buffer.from('x'), 53, '198.51.100.1'), /forbidden/);
    assert.throws(() => udp.connect(53, '198.51.100.1'), /forbidden/);
    udp.close();
    assert.throws(() => dns.lookup('example.com', () => {}), /forbidden/);
    assert.throws(() => dns.promises.lookup('example.com'), /forbidden/);
    assert.throws(() => dns.lookupService('198.51.100.1', 443, () => {}), /forbidden/);
    assert.throws(() => dns.promises.lookupService('198.51.100.1', 443), /forbidden/);
    assert.throws(() => dns.resolve4('example.com', () => {}), /forbidden/);
    assert.throws(() => new dns.promises.Resolver().resolve4('example.com'), /forbidden/);
  `;
  const result = spawnSync(process.execPath, ['--require', join(preloadHome, 'offline.cjs')], {
    input: program,
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, HOME: preloadHome, NODE_OPTIONS: '' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(join(preloadHome, 'network-attempts')), 'denied attempts are recorded');
} finally {
  rmSync(preloadHome, { recursive: true, force: true });
}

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
