/**
 * `lc room` client behavior against fake servers: re-verification after a network error,
 * stop requests, and the --api address parser.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { healthProof } from '../../src/api/auth.js';
import { followRun } from '../../src/cli/room/follow.js';
import { ApiError, resolveApiBaseUrl, stopRun } from '../../src/cli/room/http.js';
import { setupStartCtrlC } from '../../src/cli/room/start.js';

const TOKEN = 'd'.repeat(64);

interface FakeState {
  status: string;
  stopStatus: number;
  proves: boolean;
  paths: string[];
  auth: Array<string | undefined>;
  /** Paths requested on each accepted connection, in order. */
  connections: string[][];
  /** Transcript rows stored so far, numbered 1..entries. */
  entries: number;
  /** Rows the run writes while its status is being read. */
  writtenDuringStatus: number;
}

function transcriptPage(state: FakeState, url: URL) {
  const after = Number(url.searchParams.get('after') ?? '0');
  const limit = Number(url.searchParams.get('limit') ?? '200');
  const entries = [];
  for (let seq = after + 1; seq <= Math.min(state.entries, after + limit); seq++) {
    entries.push({
      id: `e${seq}`,
      run_id: 'r1-1',
      sequence: seq,
      actor: 'judge',
      act_type: 'ruling',
      content: `entry ${seq}`,
      is_ai_generated: true,
      phase_id: 'p1',
      turn_act: 'speak',
      timestamp: '2024-01-01T00:00:00Z',
      seat: null,
    });
  }
  const next = entries.length > 0 ? entries[entries.length - 1].sequence : after;
  return { entries, total: state.entries, limit, next_after: next };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

const connectionPaths = new WeakMap<object, string[]>();

function handle(state: FakeState, req: IncomingMessage, res: ServerResponse, port: number): void {
  const url = new URL(req.url ?? '/', 'http://localhost');
  state.paths.push(url.pathname);
  connectionPaths.get(req.socket)?.push(url.pathname);
  state.auth.push(req.headers.authorization);
  if (url.pathname === '/api/v1/health') {
    const challenge = url.searchParams.get('challenge') ?? '';
    const proof = healthProof(TOKEN, challenge, '127.0.0.1', port);
    return json(res, 200, state.proves ? { address: '127.0.0.1', port, proof } : {});
  }
  if (url.pathname === '/api/v1/runs/r1/transcript') {
    return json(res, 200, transcriptPage(state, url));
  }
  if (url.pathname === '/api/v1/runs/r1') {
    state.entries += state.writtenDuringStatus;
    return json(res, 200, { run: { status: state.status } });
  }
  if (url.pathname === '/api/v1/runs/r1/stop') {
    return json(res, state.stopStatus, { error: { message: 'Run is not active here.' } });
  }
  json(res, 404, {});
}

const servers: Server[] = [];

async function fakeServer(
  overrides: Partial<FakeState> = {},
  port = 0,
): Promise<{ server: Server; state: FakeState; port: number }> {
  const state: FakeState = {
    status: 'running',
    stopStatus: 200,
    proves: true,
    paths: [],
    auth: [],
    connections: [],
    entries: 0,
    writtenDuringStatus: 0,
    ...overrides,
  };
  const server = createServer((req, res) =>
    handle(state, req, res, (server.address() as AddressInfo).port),
  );
  server.on('connection', (socket) => {
    const paths: string[] = [];
    connectionPaths.set(socket, paths);
    state.connections.push(paths);
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  servers.push(server);
  return { server, state, port: (server.address() as AddressInfo).port };
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    servers
      .splice(0)
      .filter((s) => s.listening)
      .map(closeServer),
  );
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('lc room follow after a network error', () => {
  it('re-verifies the server and never sends the token to a squatter on the port', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => lines.push(line));
    const real = await fakeServer();
    const following = followRun(`http://127.0.0.1:${real.port}`, 'r1', TOKEN, { mode: 'human' });
    await vi.waitFor(() => expect(real.state.paths).toContain('/api/v1/runs/r1/transcript'));
    await closeServer(real.server);
    // Let the next poll fail with a refused connection before the squatter binds.
    await sleep(2500);
    const squatter = await fakeServer({ proves: false }, real.port);

    expect(await following).toBe(1);
    expect(squatter.state.paths).toContain('/api/v1/health');
    expect(squatter.state.auth.every((header) => header === undefined)).toBe(true);
    expect(lines.join('\n')).toMatch(/did not prove it holds the API token/);
  }, 30_000);

  it('never sends the token to a squatter that binds the port between two polls', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const real = await fakeServer();
    const following = followRun(`http://127.0.0.1:${real.port}`, 'r1', TOKEN, { mode: 'human' });
    await vi.waitFor(() => expect(real.state.paths).toContain('/api/v1/runs/r1/transcript'));
    await closeServer(real.server);
    // Bind at once, inside the poll interval, so the next poll meets the squatter and no error.
    const squatter = await fakeServer({ proves: false, status: 'completed' }, real.port);

    expect(await following).toBe(1);
    expect(squatter.state.paths).toContain('/api/v1/health');
    expect(squatter.state.auth.every((header) => header === undefined)).toBe(true);
  }, 30_000);

  it('proves the server once per connection and reuses a proven connection', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const real = await fakeServer();
    const following = followRun(`http://127.0.0.1:${real.port}`, 'r1', TOKEN, { mode: 'human' });
    await vi.waitFor(() => expect(real.state.paths.length).toBeGreaterThanOrEqual(5), {
      timeout: 5000,
    });
    real.state.status = 'completed';

    expect(await following).toBe(0);
    for (const paths of real.state.connections.filter((p) => p.length > 0)) {
      expect(paths[0]).toBe('/api/v1/health');
      expect(paths.filter((p) => p === '/api/v1/health')).toHaveLength(1);
    }
    const health = real.state.paths.filter((p) => p === '/api/v1/health').length;
    expect(health).toBeLessThan(real.state.paths.length - health);
  }, 30_000);

  it('keeps following once the restarted server proves it holds the token', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const real = await fakeServer();
    const following = followRun(`http://127.0.0.1:${real.port}`, 'r1', TOKEN, { mode: 'human' });
    await vi.waitFor(() => expect(real.state.paths).toContain('/api/v1/runs/r1/transcript'));
    await closeServer(real.server);
    await sleep(2500);
    const restarted = await fakeServer({ status: 'completed' }, real.port);

    expect(await following).toBe(0);
    expect(restarted.state.paths[0]).toBe('/api/v1/health');
    expect(restarted.state.auth).toContain(`Bearer ${TOKEN}`);
  }, 30_000);
});

describe('lc room follow of a finished run', () => {
  it('emits every transcript row past the first page before the final status', async () => {
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    const fake = await fakeServer({ status: 'completed', entries: 230, writtenDuringStatus: 15 });
    const code = await followRun(`http://127.0.0.1:${fake.port}`, 'r1', TOKEN, {
      mode: 'ndjson',
    });
    vi.mocked(process.stdout.write).mockRestore();

    expect(code).toBe(0);
    const events = written.map((line) => JSON.parse(line) as { type: string; payload: never });
    const sequences = events
      .filter((e) => e.type === 'transcript_entry')
      .map((e) => (e.payload as { sequence: number }).sequence);
    expect(sequences).toEqual(Array.from({ length: 245 }, (_, i) => i + 1));
    expect(events[events.length - 1].type).toBe('final_status');
  });
});

describe('lc room stop', () => {
  it('stopRun raises an ApiError when the server refuses the stop', async () => {
    const fake = await fakeServer({ stopStatus: 409 });
    const stop = stopRun(`http://127.0.0.1:${fake.port}`, 'r1', TOKEN);
    await expect(stop).rejects.toBeInstanceOf(ApiError);
    await expect(stop).rejects.toMatchObject({ status: 409 });
  });

  it('a first Ctrl+C in room start requests a stop, awaits it, and keeps watching', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => lines.push(line));
    const fake = await fakeServer({ stopStatus: 409 });
    const base = `http://127.0.0.1:${fake.port}`;
    const { detachRequested, handleCtrlC } = setupStartCtrlC(base, 'r1', TOKEN, 'human');
    try {
      await handleCtrlC();
      expect(fake.state.paths).toContain('/api/v1/runs/r1/stop');
      expect(detachRequested.value).toBe(false);
      expect(lines.join('\n')).toMatch(/Could not request stop/);

      fake.state.status = 'stopped';
      expect(await followRun(base, 'r1', TOKEN, { mode: 'human', detachRequested })).toBe(0);
    } finally {
      process.off('SIGINT', handleCtrlC);
    }
  });
});

describe('lc room --api address', () => {
  it.each([
    ['127.0.0.1:7411', 'http://127.0.0.1:7411'],
    ['localhost:7411', 'http://localhost:7411'],
    ['[::1]:7411', 'http://[::1]:7411'],
  ])('accepts %s', (address, expected) => {
    expect(resolveApiBaseUrl(address)).toBe(expected);
  });

  it.each(['::1:7411', 'localhost:7411:9', 'localhost', '127.0.0.1:0', '127.0.0.1:x', 'a@b:1'])(
    'rejects %s as malformed',
    (address) => {
      expect(() => resolveApiBaseUrl(address)).toThrow(/Invalid API address/);
    },
  );

  it('rejects a non-loopback host', () => {
    expect(() => resolveApiBaseUrl('10.0.0.5:7411')).toThrow(/loopback/);
  });
});
