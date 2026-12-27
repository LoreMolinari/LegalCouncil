import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempHome, REPO_ROOT, runCli } from '../helpers/cli-contract.js';

const home = makeTempHome('lc-demo-script-');
const guiIndex = join(REPO_ROOT, 'gui/dist/index.html');
let createdGui = false;

beforeAll(() => {
  if (!existsSync(guiIndex)) {
    mkdirSync(join(REPO_ROOT, 'gui/dist'), { recursive: true });
    writeFileSync(guiIndex, '<html></html>');
    createdGui = true;
  }
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  if (createdGui) rmSync(guiIndex, { force: true });
});

describe('demo command', () => {
  it('runs a seeded mock case despite inherited fault injection without changing saved settings', async () => {
    const configured = await runCli(['config', 'set', 'default_provider', 'anthropic'], { home });
    expect(configured.status, configured.stderr).toBe(0);

    const env = {
      ...process.env,
      HOME: home,
      LC_CONFIG_DEFAULT_PROVIDER: 'openai',
      LC_CONFIG_GLOBAL_BUDGET_USD: '0.25',
      LC_MOCK_FAIL_AT: '1',
      LC_MOCK_TEST_GATE: join(home, 'never-released'),
      LC_MOCK_INTERRUPT_AFTER_TURN: '1',
    };
    const child = spawn(process.execPath, [join(REPO_ROOT, 'scripts/demo.mjs'), '--port', '0'], {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => (output += chunk));
    child.stderr.on('data', (chunk: string) => (output += chunk));
    const exited = new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', resolve);
    });

    try {
      const deadline = Date.now() + 30_000;
      while (!output.includes('Legal Council API listening on')) {
        if (child.exitCode !== null) throw new Error(`Demo exited early: ${output}`);
        if (Date.now() > deadline) throw new Error(`Demo did not start: ${output}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const base = /Legal Council API listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
      if (!base) throw new Error(`Missing server address: ${output}`);
      const token = readFileSync(join(home, '.legal-council/api-token'), 'utf8').trim();
      const response = await fetch(`${base}/api/v1/settings`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(200);
      const settings = (await response.json()) as {
        config: { default_provider: string };
        config_sources: { default_provider: string };
      };
      expect(settings.config.default_provider).toBe('mock');
      expect(settings.config_sources.default_provider).toBe('environment');

      const seededRun = /civil: case [^,]+, run ([^\s]+)/.exec(output)?.[1];
      if (!seededRun) throw new Error(`Missing seeded civil run: ${output}`);
      const launch = await fetch(`${base}/api/v1/runs/${seededRun}/launch`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          confirm_cost: true,
          expected_provider: 'mock',
          expected_model: 'mock',
          expected_base_url: '',
        }),
      });
      expect(launch.status, await launch.text()).toBe(202);
      const completionDeadline = Date.now() + 20_000;
      let status = '';
      while (Date.now() < completionDeadline) {
        const response = await fetch(`${base}/api/v1/runs/${seededRun}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(response.status).toBe(200);
        const body = (await response.json()) as { run: { status: string } };
        status = body.run.status;
        if (status !== 'running' && status !== 'pending') break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(status).toBe('completed');
    } finally {
      child.kill('SIGTERM');
      await exited;
    }

    const saved = await runCli(['config', 'show', '--json'], { home });
    expect(saved.status, saved.stderr).toBe(0);
    expect(JSON.parse(saved.stdout).default_provider).toBe('anthropic');
  }, 60_000);
});
