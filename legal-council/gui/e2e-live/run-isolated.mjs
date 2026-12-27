import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const gui = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const configurations = new Map([
  ['journey', 'playwright.live.config.ts'],
  ['fault', 'e2e-live/playwright.fault.config.ts'],
  ['checkpoint', 'e2e-live/playwright.checkpoint.config.ts'],
  ['restart', 'e2e-live/playwright.restart.config.ts'],
]);
const [suite, ...arguments_] = process.argv.slice(2);
const config = configurations.get(suite);

if (!config) {
  console.error(
    'Usage: node e2e-live/run-isolated.mjs <journey|fault|checkpoint|restart> [Playwright arguments]',
  );
  process.exit(2);
}

if (arguments_.some((argument) => argument !== '--list' && !/^--output=.+$/.test(argument))) {
  console.error('Only --list and --output=<directory> may be passed to the selected suite.');
  process.exit(2);
}

const env = { ...process.env };
for (const name of Object.keys(env)) {
  if (
    name.startsWith('LC_CONFIG_') ||
    [
      'NODE_OPTIONS',
      'NODE_PATH',
      'LEGAL_COUNCIL_MODEL',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'LITELLM_API_KEY',
      'LC_MOCK_FAIL_AT',
      'LC_MOCK_TEST_GATE',
      'LC_MOCK_INTERRUPT_AFTER_TURN',
      'LC_LIVE_MOCK_FAIL_AT',
      'LC_LIVE_MOCK_INTERRUPT_AFTER_TURN',
      'LC_LIVE_GATE_DIR',
      'LC_LIVE_GATE_POINTER',
      'LC_LIVE_NETWORK_ATTEMPTS',
    ].includes(name)
  ) {
    delete env[name];
  }
}

if (!arguments_.some((argument) => argument.startsWith('--output='))) {
  const outputRoot = resolve(gui, 'test-results', 'live');
  mkdirSync(outputRoot, { recursive: true });
  const output = mkdtempSync(resolve(outputRoot, `${suite}-`));
  arguments_.push(`--output=${output}`);
  console.log(`Live E2E artifacts: ${output}`);
}

if (env.LC_LIVE_PORT === undefined) {
  const port = await new Promise((resolvePort, reject) => {
    const listener = createServer();
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const address = listener.address();
      if (!address || typeof address === 'string') {
        listener.close();
        reject(new Error('Could not select a loopback port'));
        return;
      }
      listener.close((error) => (error ? reject(error) : resolvePort(address.port)));
    });
  });
  env.LC_LIVE_PORT = String(port);
}
console.log(`Live E2E loopback port: ${env.LC_LIVE_PORT}`);

const networkDirectory = mkdtempSync(resolve(tmpdir(), 'legal-council-live-network-'));
const networkAttempts = resolve(networkDirectory, 'attempts');
let gateDirectory;
try {
  gateDirectory = mkdtempSync(resolve(tmpdir(), 'legal-council-live-gate-'));
} catch (error) {
  rmSync(networkDirectory, { recursive: true, force: true });
  throw error;
}
env.LC_LIVE_NETWORK_ATTEMPTS = networkAttempts;
env.LC_LIVE_GATE_DIR = gateDirectory;
env.LC_LIVE_GATE_POINTER = resolve(gateDirectory, 'pointer');
env.NODE_OPTIONS = `--require=${JSON.stringify(resolve(gui, 'e2e-live/offline-guard.cjs'))}`;

function cleanup() {
  rmSync(networkDirectory, { recursive: true, force: true });
  rmSync(gateDirectory, { recursive: true, force: true });
}

const child = spawn(
  process.execPath,
  [resolve(gui, 'node_modules/@playwright/test/cli.js'), 'test', '-c', config, ...arguments_],
  { cwd: gui, env, stdio: 'inherit' },
);
child.on('error', (error) => {
  console.error(error);
  cleanup();
  process.exitCode = 1;
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}
child.on('exit', (code, signal) => {
  const attempted = existsSync(networkAttempts);
  if (attempted) console.error('Live E2E failed: blocked Node network access was attempted.');
  cleanup();
  process.exitCode = attempted ? 1 : (code ?? (signal ? 1 : 0));
});
