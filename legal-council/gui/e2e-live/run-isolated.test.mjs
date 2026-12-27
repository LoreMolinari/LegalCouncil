import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const directory = dirname(fileURLToPath(import.meta.url));
const launcher = join(directory, 'run-isolated.mjs');
const gui = resolve(directory, '..');
const playwright = join(gui, 'node_modules/@playwright/test/cli.js');
const harnessDirectories = async (home) =>
  (await readdir(home)).filter((name) => /^legal-council-live-(gate|network)-/.test(name));

test('direct live config invocation fails before allocating a gate or starting a server', async () => {
  const home = await mkdtemp(join(tmpdir(), 'lc-live-direct-'));
  try {
    for (const config of [
      'playwright.live.config.ts',
      'e2e-live/playwright.fault.config.ts',
      'e2e-live/playwright.checkpoint.config.ts',
      'e2e-live/playwright.restart.config.ts',
    ]) {
      const result = spawnSync(process.execPath, [playwright, 'test', '-c', config], {
        cwd: gui,
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          TMPDIR: home,
          NODE_OPTIONS: '',
          LC_LIVE_GUARD_ACTIVE: '1',
          LC_LIVE_GATE_DIR: '',
          LC_LIVE_GATE_POINTER: '',
          LC_LIVE_NETWORK_ATTEMPTS: '',
        },
      });
      assert.ifError(result.error);
      assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /Live E2E requires the isolation launcher/);
    }
    assert.deepEqual(await harnessDirectories(home), []);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('launcher cleans temporary gates after discovery and configuration failure', async () => {
  const home = await mkdtemp(join(tmpdir(), 'lc-live-gates-'));
  try {
    for (const suite of ['journey', 'fault', 'checkpoint', 'restart']) {
      const result = spawnSync(
        process.execPath,
        [launcher, suite, '--list', `--output=${join(home, 'output')}`],
        {
          cwd: gui,
          encoding: 'utf8',
          timeout: 30_000,
          env: { ...process.env, TMPDIR: home, LC_LIVE_PORT: '28473' },
        },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.deepEqual(await harnessDirectories(home), []);
    }
    const failure = spawnSync(
      process.execPath,
      [launcher, 'journey', '--list', `--output=${join(home, 'output')}`],
      {
        cwd: gui,
        encoding: 'utf8',
        timeout: 30_000,
        env: { ...process.env, TMPDIR: home, LC_LIVE_PORT: 'invalid' },
      },
    );
    assert.ifError(failure.error);
    assert.notEqual(failure.status, 0);
    assert.match(failure.stderr, /LC_LIVE_PORT must be a valid TCP port/);
    assert.deepEqual(await harnessDirectories(home), []);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('parallel launchers use distinct outputs and avoid an occupied default port', async () => {
  const home = await mkdtemp(join(tmpdir(), 'lc-launcher-parallel-'));
  const occupied = createServer();
  const outputs = [];
  try {
    await new Promise((resolveListen, reject) => {
      occupied.once('error', reject);
      occupied.listen(0, '127.0.0.1', resolveListen);
    });
    const occupiedPort = occupied.address().port;
    const launch = (suite, extraArgs = [], port) =>
      new Promise((resolveLaunch, reject) => {
        const env = { ...process.env };
        delete env.LC_LIVE_PORT;
        if (port !== undefined) env.LC_LIVE_PORT = port;
        const child = spawn(process.execPath, [launcher, suite, '--list', ...extraArgs], {
          cwd: gui,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let output = '';
        child.stdout.on('data', (chunk) => (output += chunk));
        child.stderr.on('data', (chunk) => (output += chunk));
        child.once('error', reject);
        child.once('exit', (code) => {
          assert.equal(code, 0, output);
          resolveLaunch(output);
        });
      });
    const calls = await Promise.all([launch('journey'), launch('fault')]);
    const explicitOutput = join(home, 'explicit-output');
    const explicit = await launch('checkpoint', [`--output=${explicitOutput}`], '28473');
    const ports = [];
    for (const call of calls) {
      const output = call.match(/Live E2E artifacts: (.+)/)?.[1];
      const port = call.match(/Live E2E loopback port: (\d+)/)?.[1];
      assert.ok(output);
      assert.ok(port);
      outputs.push(output);
      assert.ok(output.startsWith(join(gui, 'test-results', 'live') + '/'));
      assert.ok(Number(port) > 0 && Number(port) <= 65535);
      assert.notEqual(Number(port), occupiedPort);
      ports.push(port);
    }
    assert.notEqual(outputs[0], outputs[1]);
    assert.notEqual(ports[0], ports[1]);
    assert.doesNotMatch(explicit, /Live E2E artifacts:/);
    assert.match(explicit, /Live E2E loopback port: 28473/);
  } finally {
    await new Promise((resolveClose) => occupied.close(resolveClose));
    await Promise.all(outputs.map((output) => rm(output, { recursive: true, force: true })));
    await rm(home, { recursive: true, force: true });
  }
});

test('launcher fails when Playwright catches a denied network attempt', async () => {
  const home = await mkdtemp(join(tmpdir(), 'lc-launcher-network-'));
  const preload = join(home, 'preload.cjs');
  try {
    await writeFile(
      preload,
      `if (process.argv[1]?.endsWith('/e2e-live/run-isolated.mjs')) {
        const childProcess = require('node:child_process');
        const originalSpawn = childProcess.spawn;
        childProcess.spawn = function (command, args, options) {
          return originalSpawn(command, ['-e',
            "try { require('node:net').connect(443, '198.51.100.1'); } catch {}"], options);
        };
      }`,
    );
    const result = await new Promise((resolveResult, reject) => {
      const child = spawn(
        process.execPath,
        ['--require', preload, launcher, 'journey', '--list', `--output=${join(home, 'output')}`],
        {
          cwd: gui,
          env: { ...process.env, NODE_OPTIONS: '' },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let output = '';
      child.stdout.on('data', (chunk) => (output += chunk));
      child.stderr.on('data', (chunk) => (output += chunk));
      child.once('error', reject);
      child.once('exit', (code) => resolveResult({ code, output }));
    });
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, /blocked Node network access was attempted/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
