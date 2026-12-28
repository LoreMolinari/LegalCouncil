/**
 * `runs launch` without `--yes` shows the cost, cap and destination and asks for the cap. Without a
 * terminal it shows them and refuses. The mock provider keeps every launch offline.
 */

import Database from 'better-sqlite3';
import { beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CLI_ENTRY,
  createdRunId,
  makeTempHome,
  ndjsonEvents,
  REPO_ROOT,
  runCli,
  stderrText,
  stripAnsi,
} from '../helpers/cli-contract.js';

const FAKE_TTY = pathToFileURL(join(REPO_ROOT, 'tests/cli/fixtures/fake-tty.mjs')).href;

let home: string;

async function lc(...args: string[]) {
  const result = await runCli(['--yes', ...args], { home });
  expect(result.status, `lc ${args.join(' ')}\n${result.stderr}`).toBe(0);
  return result;
}

async function newRun(): Promise<string> {
  const created = await lc(
    'runs',
    'create',
    'launch-case',
    'civil_ordinary',
    '--n-runs',
    '1',
    '--cost-cap',
    '5',
  );
  return createdRunId(created);
}

function storeCap(runId: string, cap: number): void {
  const db = new Database(join(home, '.legal-council', 'legal-council.db'));
  db.prepare('UPDATE runs SET cost_cap_usd = ? WHERE id = ?').run(cap, runId);
  db.close();
}

async function runStatus(runId: string): Promise<string> {
  const result = await lc('runs', 'status', runId, '--json');
  return JSON.parse(result.stdout).status;
}

const atTerminal = (args: string[], input: string) =>
  runCli(args, {
    home,
    input,
    env: { NODE_OPTIONS: `--import ${FAKE_TTY}` },
    timeoutMs: 60_000,
  });

beforeAll(async () => {
  home = makeTempHome('lc-launch-confirm-');
  const atto = join(home, 'atto.txt');
  writeFileSync(atto, 'Atto di citazione. Il convenuto non ha pagato il canone.\n', 'utf8');
  await lc('db', 'init');
  await lc('config', 'set', 'default_provider', 'mock');
  await lc('cases', 'create', 'civil', 'attore', '2024-01-15', '--id', 'launch-case');
  await lc('cases', 'upload', 'launch-case', atto, '--side', 'attore', '--classification', 'claim');
  await lc('cases', 'draft-dossier', 'launch-case');
  await lc('cases', 'finalize-dossier', 'launch-case');
}, 180_000);

describe('runs launch without --yes and without a terminal', () => {
  it('prints the cost, cap and destination, then refuses', async () => {
    const runId = await newRun();
    const result = await runCli(['runs', 'launch', runId], { home });
    const out = stripAnsi(result.stdout);
    expect(result.status).toBe(1);
    expect(out).toContain('WARNING: Estimated cost');
    expect(out).toMatch(/^Provider: +mock$/m);
    expect(out).toMatch(/^Model: +mock$/m);
    expect(out).toMatch(/^Endpoint: +\(none, offline mock\)$/m);
    expect(stderrText(result)).toMatch(/needs a terminal/);
    expect(await runStatus(runId)).toBe('pending');
  });

  it('shows the estimate for the provider configured now, not the one at creation', async () => {
    const runId = await newRun();
    const result = await runCli(['runs', 'launch', runId], {
      home,
      env: { LC_CONFIG_DEFAULT_PROVIDER: 'openai', LC_CONFIG_DEFAULT_MODEL: 'gpt-6-astra' },
    });
    expect(result.status).toBe(1);
    const warning = /WARNING: Estimated cost \$(\d+\.\d+)/.exec(stripAnsi(result.stdout));
    expect(Number(warning?.[1]), result.stdout + result.stderr).toBeGreaterThan(0);
  });

  it('uses the --cap value, not a stored cap that is out of range', async () => {
    const runId = await newRun();
    storeCap(runId, 99999999);
    const result = await runCli(['runs', 'launch', runId, '--cap', '5'], { home });
    expect(stripAnsi(result.stdout)).toContain('Hard cap: $5.00');
    expect(stderrText(result)).toMatch(/needs a terminal/);
  });

  it.each([0, -1, 99999999])(
    'names the invalid stored cap %d and launches with a valid --cap',
    async (cap) => {
      const runId = await newRun();
      storeCap(runId, cap);
      for (const yes of [[], ['--yes']]) {
        const refused = await runCli(['--ndjson', 'runs', 'launch', runId, ...yes], { home });
        expect(refused.status).toBe(1);
        expect(stderrText(refused)).toMatch(/stored cost cap of run .* not valid.*--cap/);
        expect(ndjsonEvents(refused).map((event) => event.type)).not.toContain('run_started');
      }
      await lc('runs', 'launch', runId, '--cap', '5');
      expect(await runStatus(runId)).toBe('completed');
    },
    60_000,
  );

  it('emits no run_started event in NDJSON mode', async () => {
    const runId = await newRun();
    const result = await runCli(['--ndjson', 'runs', 'launch', runId], { home });
    expect(result.status).toBe(1);
    const types = ndjsonEvents(result).map((event) => event.type);
    expect(types).not.toContain('run_started');
    expect(types).toContain('cli_error');
    expect(await runStatus(runId)).toBe('pending');
  });

  it('shows a destination with control characters as visible text', async () => {
    const runId = await newRun();
    const result = await runCli(['runs', 'launch', runId], {
      home,
      env: {
        LC_CONFIG_DEFAULT_PROVIDER: 'litellm',
        LC_CONFIG_DEFAULT_MODEL: 'gpt\u001b[2A',
        LC_CONFIG_LITELLM_BASE_URL: 'http://localhost:4000',
      },
    });
    expect(result.status).toBe(1);
    const model = result.stdout.split('\n').find((line) => line.startsWith('Model:'));
    expect(model).toMatch(/^Model: +gpt\\u\{001b\}\[2A$/);
    expect(result.stdout).toMatch(/^Endpoint: +http:\/\/localhost:4000$/m);
  });
});

describe('runs launch without --yes at a terminal', () => {
  it('launches when the user types the cap', async () => {
    const runId = await newRun();
    const result = await atTerminal(['runs', 'launch', runId], '5\n');
    expect(result.status, result.stderr).toBe(0);
    expect(stripAnsi(result.stdout)).toContain('To confirm, type the exact cap: 5');
    expect(await runStatus(runId)).toBe('completed');
  });

  it('cancels on a different cap without starting the run', async () => {
    const runId = await newRun();
    const result = await atTerminal(['runs', 'launch', runId], '4\n');
    expect(result.status).toBe(1);
    expect(stripAnsi(result.stdout)).toContain('Input did not match. Launch cancelled.');
    expect(await runStatus(runId)).toBe('pending');
  });

  it('refuses when the destination changes while the prompt waits', async () => {
    const runId = await newRun();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      NO_COLOR: '1',
      NODE_OPTIONS: `--import ${FAKE_TTY}`,
    };
    for (const name of Object.keys(env)) {
      if (/^(OPENAI|ANTHROPIC|LITELLM)_/.test(name) || name.startsWith('LC_CONFIG_'))
        delete env[name];
    }
    const child = spawn(process.execPath, [CLI_ENTRY, 'runs', 'launch', runId], {
      cwd: REPO_ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => (stderr += chunk));
    const prompted = new Promise<void>((resolve) => {
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
        if (stdout.includes('To confirm, type the exact cap')) resolve();
      });
    });
    const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
    try {
      await prompted;
      await lc('config', 'set', 'default_provider', 'openai');
      child.stdin.end('5\n');
      expect(await closed, stdout + stderr).toBe(1);
      expect(stderr).toMatch(/not the one confirmed/);
      expect(await runStatus(runId)).toBe('pending');
    } finally {
      child.kill();
      await lc('config', 'set', 'default_provider', 'mock');
    }
  }, 60_000);
});
