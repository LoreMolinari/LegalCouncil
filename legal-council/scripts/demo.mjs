import { spawn, spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = resolve(root, 'dist/cli/index.js');
const env = { ...process.env, LC_CONFIG_DEFAULT_PROVIDER: 'mock' };
delete env.LC_MOCK_FAIL_AT;
delete env.LC_MOCK_TEST_GATE;
delete env.LC_MOCK_INTERRUPT_AFTER_TURN;

const seed = spawnSync(process.execPath, [cli, 'demo', 'seed'], {
  cwd: root,
  env,
  stdio: 'inherit',
});
if (seed.error) throw seed.error;
if (seed.status !== 0) process.exit(seed.status ?? 1);

const server = spawn(
  process.execPath,
  [cli, 'serve', '--gui', '--open', ...process.argv.slice(2)],
  {
    cwd: root,
    env,
    stdio: 'inherit',
  },
);
server.on('error', (error) => {
  console.error(error);
  process.exitCode = 1;
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.kill(signal));
}
server.on('exit', (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
