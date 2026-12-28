/**
 * `lc room start` and `lc room attach` as a user at a terminal drives them. The compiled CLI runs
 * with `fixtures/fake-tty.mjs`, which makes its piped stdio report a TTY, against a fake server
 * that proves it holds the token and records every request.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { healthProof } from '../../src/api/auth.js';
import { makeTempHome, REPO_ROOT, runCli, stripAnsi } from '../helpers/cli-contract.js';

const TOKEN = 'f'.repeat(64);
const FAKE_TTY = pathToFileURL(join(REPO_ROOT, 'tests/cli/fixtures/fake-tty.mjs')).href;
const STDOUT_TTY_ONLY = pathToFileURL(
  join(REPO_ROOT, 'tests/cli/fixtures/fake-tty-stdout-only.mjs'),
).href;

interface Recorded {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

let server: Server;
let api: string;
let home: string;
let requests: Recorded[] = [];
let hostileReads = 0;
let engineSettings: Record<string, string> = { default_provider: 'mock' };

const run = (status: string, active = false) => ({
  id: 'r1',
  status,
  active_in_this_process: active,
  cost_cap_usd: 57.3,
  spend_usd: 0,
  cost_estimate_usd: 40,
  n_runs: 1,
  seats: [],
  created_at: '2024-01-01T00:00:00Z',
  started_at: null,
  completed_at: null,
});

/** The answer for each route; the run `live` stays running and owned so attach keeps following. */
function answer(method: string, path: string): unknown {
  if (path === '/api/v1/cases/c1') return { case: { id: 'c1', dossier_finalized: true } };
  if (path === '/api/v1/procedures') return { procedures: [{ id: 'civil_ordinary' }] };
  if (path === '/api/v1/settings') return { config: engineSettings };
  if (path === '/api/v1/cases/c1/runs/estimate') {
    const estimate = { n_runs: 1, cost_estimate_usd: 40, cost_per_run_usd: 40 };
    return { estimate: { ...estimate, suggested_cap_usd: 57.3 } };
  }
  if (path === '/api/v1/cases/c1/runs' && method === 'POST') return { run: run('pending') };
  if (path === '/api/v1/runs/r1/launch') return { run: run('running') };
  if (path === '/api/v1/runs/r1') return { run: run('completed') };
  if (path === '/api/v1/runs/live') return { run: { ...run('running', true), id: 'live' } };
  if (path === '/api/v1/runs/done') return { run: { ...run('completed', true), id: 'done' } };
  if (path === '/api/v1/runs/hostile') {
    hostileReads += 1;
    const status = hostileReads === 1 ? 'running\u001b[2J' : 'completed';
    return { run: { ...run(status), id: 'hostile' } };
  }
  if (path === '/api/v1/runs/hostile/transcript' && hostileReads === 1) {
    const entry = {
      id: 'e1',
      run_id: 'hostile-1\u001b]52;c;ZXZpbA==\u0007',
      sequence: 1,
      actor: 'giudice',
      act_type: 'written',
      content: 'testo',
      is_ai_generated: true,
      phase_id: 'p1',
      turn_act: 't1',
      timestamp: '2024-01-01T00:00:00Z',
      seat: 'giudice',
    };
    return { entries: [entry], total: 1, limit: 200, next_after: 1 };
  }
  if (path.endsWith('/transcript')) return { entries: [], total: 0, limit: 200, next_after: 0 };
  return undefined;
}

function handle(req: IncomingMessage, res: ServerResponse): void {
  let raw = '';
  req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
  req.on('end', () => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    const port = (server.address() as AddressInfo).port;
    let body: unknown;
    if (url.pathname === '/api/v1/health') {
      const proof = healthProof(TOKEN, url.searchParams.get('challenge') ?? '', '127.0.0.1', port);
      body = { status: 'ok', api_version: 'v1', address: '127.0.0.1', port, proof };
    } else {
      requests.push({ method, path: url.pathname, body: raw ? JSON.parse(raw) : {} });
      body = answer(method, url.pathname);
    }
    res.writeHead(body === undefined ? 404 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body ?? {}));
  });
}

beforeAll(async () => {
  home = makeTempHome('lc-room-tty-home-');
  mkdirSync(join(home, '.legal-council'), { recursive: true });
  writeFileSync(join(home, '.legal-council', 'api-token'), `${TOKEN}\n`, { mode: 0o600 });
  server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  api = `127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const atTerminal = (args: string[], input: string, preload = FAKE_TTY) => {
  requests = [];
  return runCli(['room', ...args, '--api', api], {
    home,
    input,
    env: { NODE_OPTIONS: `--import ${preload}` },
    timeoutMs: 15_000,
  });
};

const startC1 = (input: string, preload = FAKE_TTY) =>
  atTerminal(['start', 'c1', '--procedure', 'civil_ordinary'], input, preload);

const createdRun = () => requests.some((r) => r.path === '/api/v1/cases/c1/runs');

describe('lc room start at a terminal', () => {
  it('launches when the user types the suggested cap exactly as shown', async () => {
    const result = await startC1('57.30\n');
    const out = stripAnsi(result.stdout);
    expect(out).toContain('To confirm, type the exact cap: 57.30');
    expect(out).toContain('Run created: r1');
    expect(out).toContain('Run launched: r1');
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('ndjson_ended');
    const created = requests.find((r) => r.path === '/api/v1/cases/c1/runs');
    expect(created?.body.cost_cap_usd).toBe(57.3);
  });

  it('warns about a localhost proxy before asking for the cap', async () => {
    engineSettings = {
      default_provider: 'litellm',
      default_model: 'model',
      litellm_base_url: 'http://localhost:4000/v1',
    };
    try {
      const result = await startC1('0\n');
      expect(stripAnsi(result.stderr)).toContain('Use http://127.0.0.1:4000/v1 instead');
      expect(createdRun()).toBe(false);
    } finally {
      engineSettings = { default_provider: 'mock' };
    }
    expect((await startC1('0\n')).stderr).not.toContain('another program');
  });

  it('shows the cap with a single dollar sign', async () => {
    const result = await startC1('0\n');
    expect(stripAnsi(result.stdout)).toMatch(/Your cap: +\$57\.30\n/);
    expect(result.stdout).not.toContain('$$');
  });

  it.each([
    ['--cost-cap', '1,50'],
    ['--cost-cap', '5abc'],
    ['--cost-cap', ''],
    ['--n-runs', '1e1'],
    ['--n-runs', '0x2'],
  ])('refuses %s %j before asking for an estimate', async (flag, value) => {
    const result = await atTerminal(
      ['start', 'c1', '--procedure', 'civil_ordinary', flag, value],
      '1.50\n',
    );
    expect(result.status).toBe(1);
    expect(stripAnsi(result.stderr)).toContain(flag);
    expect(requests.some((r) => r.path.endsWith('/runs/estimate'))).toBe(false);
    expect(createdRun()).toBe(false);
  });

  it('cancels on a different cap without creating a run or printing an NDJSON terminator', async () => {
    const result = await startC1('57.31\n');
    expect(result.status).toBe(1);
    expect(stripAnsi(result.stdout)).toContain('Input did not match. Launch cancelled.');
    expect(result.stdout).not.toContain('ndjson_ended');
    expect(requests.some((r) => r.path === '/api/v1/cases/c1/runs')).toBe(false);
  });
});

describe('lc room start without a human at the keyboard', () => {
  it('refuses piped input even when stdout is a terminal', async () => {
    const result = await startC1('57.30\n', STDOUT_TTY_ONLY);
    expect(result.status).toBe(1);
    expect(result.stderr + result.stdout).toMatch(/requires an interactive terminal/);
    expect(createdRun()).toBe(false);
  });

  it('cancels with exit 1 when stdin closes before an answer', async () => {
    const result = await startC1('');
    expect(result.status).toBe(1);
    expect(stripAnsi(result.stdout)).toContain('Launch cancelled.');
    expect(createdRun()).toBe(false);
  });

  it('cancels with exit 1 on Ctrl+C at the cap prompt', async () => {
    const result = await startC1('\u0003');
    expect(result.status).toBe(1);
    expect(stripAnsi(result.stdout)).toContain('Launch cancelled.');
    expect(createdRun()).toBe(false);
  });
});

describe('lc room attach at a terminal', () => {
  it('follows an owned run without raw keystrokes when stdin is not a terminal', async () => {
    const result = await atTerminal(['attach', 'done'], '', STDOUT_TTY_ONLY);
    expect(result.stderr).not.toContain('setRawMode');
    expect(result.status).toBe(0);
    expect(stripAnsi(result.stdout)).toContain('Status: completed');
    expect(result.stdout).not.toContain('s — request a stop');
  });

  it('prints a status and sub-run id with control characters as visible text', async () => {
    hostileReads = 0;
    const result = await atTerminal(['attach', 'hostile'], '', STDOUT_TTY_ONLY);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('\u001b');
    expect(result.stdout).not.toContain('\u0007');
    expect(result.stdout).toContain('Status: running\\u{001b}[2J');
    expect(result.stdout).toContain('── hostile-1\\u{001b}]52;c;ZXZpbA==\\u{0007}: p1 ──');
  });

  it('detaches on Ctrl+C typed in raw mode while following a server-owned run', async () => {
    const result = await atTerminal(['attach', 'live'], '\u0003');
    expect(result.status).toBe(130);
    expect(stripAnsi(result.stdout)).toContain('Detaching without stopping the run (exit 130).');
    expect(result.stdout).not.toContain('ndjson_ended');
    expect(requests.some((r) => r.path === '/api/v1/runs/live/stop')).toBe(false);
  });
});
