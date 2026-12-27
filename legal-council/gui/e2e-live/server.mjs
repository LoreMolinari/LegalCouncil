import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const cli = resolve(root, 'dist/cli/index.js');
const gateDir = process.env.LC_LIVE_GATE_DIR;
const gatePointer = process.env.LC_LIVE_GATE_POINTER;
if (!gateDir || !gatePointer) throw new Error('Live E2E gate directory was not initialized');
const home = mkdtempSync(resolve(tmpdir(), 'legal-council-live-'));
const env = { ...process.env, HOME: home };
for (const key of Object.keys(env)) {
  if (
    key.startsWith('LC_CONFIG_') ||
    [
      'LC_MOCK_FAIL_AT',
      'LC_MOCK_TEST_GATE',
      'LC_MOCK_INTERRUPT_AFTER_TURN',
      'LEGAL_COUNCIL_MODEL',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'LITELLM_API_KEY',
    ].includes(key)
  )
    delete env[key];
}

function run(...args) {
  const result = spawnSync(process.execPath, [cli, '--yes', ...args], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `lc ${args.join(' ')} failed: ${result.error ?? result.stderr ?? result.stdout}`,
    );
  }
}

let server;
try {
  // The mock test controls below are honoured only under NODE_ENV=test.
  env.NODE_ENV = 'test';
  env.LC_MOCK_TEST_GATE = resolve(gateDir, 'release');
  if (process.env.LC_LIVE_MOCK_FAIL_AT) {
    env.LC_MOCK_FAIL_AT = process.env.LC_LIVE_MOCK_FAIL_AT;
  }
  if (process.env.LC_LIVE_MOCK_INTERRUPT_AFTER_TURN) {
    env.LC_MOCK_INTERRUPT_AFTER_TURN = process.env.LC_LIVE_MOCK_INTERRUPT_AFTER_TURN;
  }
  writeFileSync(gatePointer, env.LC_MOCK_TEST_GATE, { mode: 0o600 });
  writeFileSync(resolve(gateDir, 'home'), home, { mode: 0o600 });
  run('config', 'set', 'default_provider', 'mock');
  server = spawn(
    process.execPath,
    [
      cli,
      '--yes',
      'serve',
      '--gui',
      '--host',
      '127.0.0.1',
      '--port',
      process.env.LC_LIVE_PORT ?? '17411',
    ],
    { cwd: root, env, stdio: ['inherit', 'pipe', 'inherit'] },
  );
  // The fixtures read the GUI key from the link the server prints; it is new for each process.
  let printed = '';
  server.stdout.setEncoding('utf8');
  server.stdout.on('data', (chunk) => {
    process.stdout.write(chunk);
    if (printed === undefined) return;
    printed += chunk;
    const link = /Legal Council GUI: (\S+)/.exec(printed)?.[1];
    if (!link) return;
    writeFileSync(resolve(gateDir, 'gui-link'), link, { mode: 0o600 });
    printed = undefined;
  });
} catch (error) {
  console.error(
    'Live E2E setup failed. Requires built CLI/GUI, mock provider, demo seed and serve --gui.',
    error,
  );
  rmSync(home, { recursive: true, force: true });
  rmSync(gateDir, { recursive: true, force: true });
  process.exit(1);
}

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  writeFileSync(env.LC_MOCK_TEST_GATE, '');
  server.kill('SIGTERM');
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
server.on('error', (error) => {
  console.error(error);
  rmSync(home, { recursive: true, force: true });
  rmSync(gateDir, { recursive: true, force: true });
  process.exit(1);
});
server.on('exit', (code, signal) => {
  rmSync(home, { recursive: true, force: true });
  rmSync(gateDir, { recursive: true, force: true });
  process.exit(stopping ? 0 : (code ?? (signal ? 1 : 0)));
});
