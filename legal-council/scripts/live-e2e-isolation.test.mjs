import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const directory = dirname(fileURLToPath(import.meta.url));
const launcher = join(directory, '../gui/e2e-live/run-isolated.mjs');
const gui = join(directory, '../gui');

test('offline guard blocks external network connections', () => {
  const result = spawnSync(
    process.execPath,
    ['--test', join(gui, 'e2e-live/offline-guard.test.mjs')],
    { encoding: 'utf8', timeout: 30_000, env: { ...process.env, NODE_OPTIONS: '' } },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});

test('runs every live suite with poisoned caller settings removed', () => {
  const home = mkdtempSync(join(tmpdir(), 'lc-live-launcher-'));
  const preload = join(home, 'preload.cjs');
  const marker = join(home, 'preload-ran');
  writeFileSync(preload, `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'x')`);
  try {
    for (const [suite, expected] of [
      ['journey', 'journey.spec.ts'],
      ['fault', 'fault.spec.ts'],
      ['checkpoint', 'checkpoint.spec.ts'],
      ['restart', 'restart.spec.ts'],
    ]) {
      const result = spawnSync(process.execPath, [launcher, suite, '--list'], {
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          HOME: home,
          NODE_OPTIONS: `--require=${preload}`,
          NODE_PATH: join(home, 'missing'),
          LC_CONFIG_DEFAULT_PROVIDER: 'invalid',
          LC_CONFIG_GLOBAL_BUDGET_USD: 'invalid',
          LEGAL_COUNCIL_MODEL: 'invalid',
          OPENAI_API_KEY: 'unused',
          ANTHROPIC_API_KEY: 'unused',
          LITELLM_API_KEY: 'unused',
          LC_MOCK_FAIL_AT: 'invalid',
          LC_MOCK_TEST_GATE: join(home, 'wrong-gate'),
          LC_MOCK_INTERRUPT_AFTER_TURN: 'invalid',
          LC_LIVE_MOCK_FAIL_AT: 'invalid',
          LC_LIVE_MOCK_INTERRUPT_AFTER_TURN: 'invalid',
          LC_LIVE_GATE_DIR: join(home, 'missing-gate-directory'),
          LC_LIVE_GATE_POINTER: join(home, 'wrong-pointer'),
        },
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, new RegExp(expected.replace('.', '\\.')));
    }
    assert.equal(readFileSync(marker, 'utf8'), 'xxxx');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('launcher removes mock controls from the Playwright child environment', () => {
  const home = mkdtempSync(join(tmpdir(), 'lc-live-launcher-controls-'));
  const preload = join(home, 'preload.cjs');
  writeFileSync(
    preload,
    `if (process.argv[1]?.endsWith('/@playwright/test/cli.js') &&
      ['LC_MOCK_FAIL_AT', 'LC_MOCK_TEST_GATE', 'LC_MOCK_INTERRUPT_AFTER_TURN']
        .some((name) => name in process.env)) process.exit(91);`,
  );
  try {
    const result = spawnSync(
      process.execPath,
      ['--require', preload, launcher, 'journey', '--list'],
      {
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          HOME: home,
          LC_MOCK_FAIL_AT: '1',
          LC_MOCK_TEST_GATE: join(home, 'gate'),
          LC_MOCK_INTERRUPT_AFTER_TURN: '1',
        },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /journey\.spec\.ts/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('live server removes inherited mock controls before configuring its own gate', () => {
  const home = mkdtempSync(join(tmpdir(), 'lc-live-server-controls-'));
  const preload = join(home, 'preload.cjs');
  const observed = join(home, 'observed.json');
  const gatePointer = join(home, 'pointer');
  const gateDir = join(home, 'gate-dir');
  mkdirSync(gateDir);
  writeFileSync(
    preload,
    `if (process.argv[1]?.endsWith('/dist/cli/index.js')) {
      require('node:fs').writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
        fail: process.env.LC_MOCK_FAIL_AT,
        gate: process.env.LC_MOCK_TEST_GATE,
        interrupt: process.env.LC_MOCK_INTERRUPT_AFTER_TURN,
      }));
      process.exit(42);
    }`,
  );
  try {
    const result = spawnSync(
      process.execPath,
      ['--require', preload, join(gui, 'e2e-live/server.mjs')],
      {
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          TMPDIR: home,
          NODE_OPTIONS: `--require=${preload}`,
          LC_LIVE_GATE_DIR: gateDir,
          LC_LIVE_GATE_POINTER: gatePointer,
          LC_MOCK_FAIL_AT: '1',
          LC_MOCK_TEST_GATE: join(home, 'inherited-gate'),
          LC_MOCK_INTERRUPT_AFTER_TURN: '1',
        },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.deepEqual(JSON.parse(readFileSync(observed, 'utf8')), {
      gate: join(gateDir, 'release'),
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('rejects suite and test-selection overrides', () => {
  for (const args of [
    [],
    ['unknown'],
    ['journey', '--config=other.ts'],
    ['journey', '-c', 'other.ts'],
    ['journey', '--grep=nonexistent'],
    ['journey', 'nonexistent.spec.ts'],
  ]) {
    const result = spawnSync(process.execPath, [launcher, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 2, result.stderr);
  }
});

test('GUI scripts and CI run every live suite through the isolation launcher', () => {
  const packageJson = JSON.parse(readFileSync(join(gui, 'package.json'), 'utf8'));
  const workflow = readFileSync(
    join(directory, '../../.github/workflows/legal-council.yml'),
    'utf8',
  );
  for (const [script, suite, spec] of [
    ['test:e2e:live', 'journey', 'journey.spec.ts'],
    ['test:e2e:live:fault', 'fault', 'fault.spec.ts'],
    ['test:e2e:live:checkpoint', 'checkpoint', 'checkpoint.spec.ts'],
    ['test:e2e:live:restart', 'restart', 'restart.spec.ts'],
  ]) {
    assert.equal(packageJson.scripts[script], `node e2e-live/run-isolated.mjs ${suite}`);
    assert.ok(workflow.includes(`npm run ${script} -- --output=test-results/${suite}`));
    const result = spawnSync('npm', ['run', script, '--', '--list'], {
      cwd: gui,
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, LC_CONFIG_DEFAULT_PROVIDER: 'invalid', LC_LIVE_GATE_DIR: '/missing' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.ok(result.stdout.includes(spec), result.stdout);
  }
  assert.ok(workflow.includes('node --test scripts/live-e2e-isolation.test.mjs'));
});

test('launcher propagates Playwright failures without starting a server', () => {
  const home = mkdtempSync(join(tmpdir(), 'lc-live-launcher-error-'));
  const output = join(home, 'not-a-directory');
  writeFileSync(output, 'occupied');
  try {
    const result = spawnSync(process.execPath, [launcher, 'journey', `--output=${output}`], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, HOME: home, LC_LIVE_PORT: 'invalid' },
    });
    assert.ifError(result.error);
    assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /LC_LIVE_PORT must be a valid TCP port/);
    assert.ok(existsSync(output));
    assert.equal(readFileSync(output, 'utf8'), 'occupied');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
