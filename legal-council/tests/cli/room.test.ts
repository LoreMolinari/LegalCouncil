/**
 * `lc room` against the real API server. The server runs in this process on a
 * random loopback port with an isolated database; the compiled CLI runs as a child process in a
 * temporary HOME that holds the matching token file. No provider is called.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  openTestDb,
  closeDb,
  updateDossier,
  finalizeDossier,
  updateRun,
} from '../../src/db/index.js';
import { createApiServer, type ApiServer } from '../../src/api/server.js';
import { NDJSON_EVENT_TYPES } from '../../src/cli/output.js';
import { createCaseRecord } from '../../src/services/workspace.js';
import { appendTranscriptFixture } from '../helpers/db-fixtures.js';
import { seedParent } from '../api/seat-fixtures.js';
import {
  makeTempHome,
  ndjsonEvents,
  REPO_ROOT,
  productEvents,
  runCli,
  stderrText,
  stripAnsi,
} from '../helpers/cli-contract.js';

const TOKEN = 'c'.repeat(64);

let server: ApiServer;
let db: Database.Database;
let home: string;
let apiArg: string;

const room = (args: string[]) =>
  runCli(['--yes', 'room', ...args, '--api', apiArg], { home, timeoutMs: 30_000 });

function finishedRun(acts: Array<[number, string, boolean?]>, status = 'completed'): string {
  const id = seedParent(db, 'room-case', { acts });
  updateRun(db, id, { status: status as 'completed' });
  return id;
}

beforeAll(async () => {
  home = makeTempHome('lc-room-home-');
  mkdirSync(join(home, '.legal-council'), { recursive: true });
  writeFileSync(join(home, '.legal-council', 'api-token'), `${TOKEN}\n`, { mode: 0o600 });
  db = openTestDb();
  server = createApiServer({ db, token: TOKEN, logger: () => {} });
  const address = await server.listen(0, '127.0.0.1');
  apiArg = new URL(address.url).host;
  createCaseRecord(db, {
    id: 'room-case',
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  createCaseRecord(db, {
    id: 'room-ready-case',
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  updateDossier(db, 'room-ready-case', { facts: 'Il convenuto non ha pagato.' });
  finalizeDossier(db, 'room-ready-case');
}, 120_000);

afterAll(async () => {
  await server.close();
  closeDb();
});

describe('lc room attach', () => {
  it('replays a finished run, attributing every act, and exits 0', async () => {
    const id = finishedRun([
      [1, 'giudice', true],
      [2, 'attore', true],
    ]);
    const result = await room(['attach', id]);
    expect(result.status).toBe(0);
    const out = stripAnsi(result.stdout);
    expect(out).toContain(`${id}-1 · giudice · written`);
    expect(out).toContain(`${id}-2 · attore · written`);
  });

  it('filters to one sub-run and rejects an unrelated one', async () => {
    const id = finishedRun([
      [1, 'giudice'],
      [2, 'attore'],
    ]);
    const only = await room(['attach', id, '--sub-run', `${id}-2`]);
    expect(only.status).toBe(0);
    expect(only.stdout).toContain(`${id}-2 · attore`);
    expect(only.stdout).not.toContain(`${id}-1 · giudice`);

    const bad = await room(['attach', id, '--sub-run', 'other-run-1']);
    expect(bad.status).not.toBe(0);
  });

  it('exits nonzero for an errored run and for a missing run', async () => {
    const errored = finishedRun([[1, 'giudice']], 'errored');
    expect((await room(['attach', errored])).status).not.toBe(0);
    expect((await room(['attach', 'no-such-run'])).status).not.toBe(0);
  });

  it('prints multiline content on indented lines and escapes control characters', async () => {
    const id = seedParent(db, 'room-case', { acts: [[1, 'giudice']] });
    appendTranscriptFixture(db, {
      run_id: `${id}-1`,
      actor: 'attore\u001b[31m',
      act_type: 'written',
      content: 'first line\nsecond \u001b[2Jline',
      is_ai_generated: true,
    });
    updateRun(db, id, { status: 'completed' });
    const result = await room(['attach', id]);
    expect(result.stdout).toContain('  first line\n  second ');
    expect(result.stdout).not.toContain('\u001b');
    expect(result.stdout).toContain('\\u{001b}');
  });

  it('refuses a non-loopback address and a missing server', async () => {
    const remote = await runCli(['--yes', 'room', 'attach', 'x', '--api', '10.0.0.5:7411'], {
      home,
    });
    expect(remote.status).not.toBe(0);
    const down = await runCli(['--yes', 'room', 'attach', 'x', '--api', '127.0.0.1:1'], { home });
    expect(down.status).not.toBe(0);
    expect(stderrText(down) + down.stdout).toMatch(/lc serve/);
  });

  it('never stops or creates a run by attaching', async () => {
    const id = finishedRun([[1, 'giudice']]);
    const before = db.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number };
    await room(['attach', id]);
    const after = db.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number };
    expect(after.n).toBe(before.n);
  });
});

describe('lc room attach --ndjson', () => {
  it('emits only contract events, the unchanged entries, a final status and the terminator', async () => {
    const id = finishedRun([
      [1, 'giudice', true],
      [1, 'legacy', false],
    ]);
    const result = await room(['attach', id, '--ndjson']);
    expect(result.status).toBe(0);
    const lines = result.stdout.split('\n').filter(Boolean);
    for (const line of lines) {
      const event = JSON.parse(line) as { type: string };
      expect(NDJSON_EVENT_TYPES).toContain(event.type);
    }
    const events = productEvents(result);
    const entries = events.filter((e) => e.type === 'transcript_entry');
    expect(entries.map((e) => e.payload.seat)).toEqual(['giudice', 'legacy']);
    expect(entries.map((e) => e.payload.is_ai_generated)).toEqual([true, false]);
    expect(entries.map((e) => e.is_ai_generated)).toEqual([true, false]);
    expect(events.find((e) => e.type === 'final_status')?.payload.status).toBe('completed');
    expect(ndjsonEvents(result).at(-1)?.type).toBe('ndjson_ended');
    // Replay invents no live progress events.
    expect(events.some((e) => e.type === 'turn_start' || e.type === 'phase_start')).toBe(false);
  });
});

const FAKE_TTY = pathToFileURL(join(REPO_ROOT, 'tests/cli/fixtures/fake-tty.mjs')).href;
const runCount = () => (db.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number }).n;

describe('lc room start', () => {
  it('refuses a non-interactive launch, even with --yes or --ndjson', async () => {
    const before = runCount();
    for (const extra of [[], ['--ndjson']]) {
      const result = await room(['start', 'room-case', '--procedure', 'civil_ordinary', ...extra]);
      expect(result.status).not.toBe(0);
      expect(stderrText(result) + result.stdout).toContain(
        'Room start requires an interactive terminal for cost confirmation.',
      );
    }
    expect(runCount()).toBe(before);
  });

  it('requires an explicit procedure', async () => {
    const result = await room(['start', 'room-case']);
    expect(result.status).not.toBe(0);
    expect(stderrText(result)).toContain("required option '--procedure <procedureId>'");
  });

  it('reaches the cost confirmation at a terminal and cancels on a wrong cap', async () => {
    const before = runCount();
    const result = await runCli(
      ['room', 'start', 'room-ready-case', '--procedure', 'civil_ordinary', '--api', apiArg],
      {
        home,
        input: 'not-a-cap\n',
        env: { NODE_OPTIONS: `--import ${FAKE_TTY}` },
        timeoutMs: 30_000,
      },
    );
    const out = stripAnsi(result.stdout);
    expect(out).toContain('=== Room Launch Summary ===');
    expect(out).toContain('Case:          room-ready-case');
    expect(out).toMatch(/To confirm, type the exact cap: \d+\.\d{2}\n/);
    expect(out).toContain('Input did not match. Launch cancelled.');
    expect(result.status).toBe(1);
    expect(runCount()).toBe(before);
  });
});

describe('lc room token', () => {
  it('fails with a clear message and creates no token file when the server has not written one', async () => {
    const id = finishedRun([[1, 'giudice', true]]);
    const bare = makeTempHome('lc-room-no-token-');
    try {
      const result = await runCli(['--yes', 'room', 'attach', id, '--api', apiArg], {
        home: bare,
        timeoutMs: 30_000,
      });
      expect(result.status).not.toBe(0);
      expect(stderrText(result)).toContain('lc serve');
      expect(existsSync(join(bare, '.legal-council', 'api-token'))).toBe(false);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});

type Handler = (req: IncomingMessage, res: ServerResponse, port: number) => void;

/**
 * A process squatting a port while `lc serve` is down or listens elsewhere. It answers every
 * request with `handle` and records the Authorization header of each request it receives.
 */
async function withSquatter(
  handle: Handler,
  body: (api: string, authHeaders: Array<string | undefined>) => Promise<void>,
): Promise<void> {
  const authHeaders: Array<string | undefined> = [];
  const squatter = createServer((req, res) => {
    authHeaders.push(req.headers.authorization);
    handle(req, res, (squatter.address() as AddressInfo).port);
  });
  await new Promise<void>((resolve) => squatter.listen(0, '127.0.0.1', resolve));
  try {
    await body(`127.0.0.1:${(squatter.address() as AddressInfo).port}`, authHeaders);
  } finally {
    squatter.closeAllConnections();
    await new Promise<void>((resolve) => squatter.close(() => resolve()));
  }
}

/** A squatter that answers /health with `answer` and 404 elsewhere. */
const answering =
  (answer: (challenge: string | null, port: number) => Record<string, unknown>): Handler =>
  (req, res, port) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const status = url.pathname === '/api/v1/health' ? 200 : 404;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(status === 200 ? answer(url.searchParams.get('challenge'), port) : {}));
  };

const proofWith = (token: string, challenge: string | null, port: number) =>
  createHmac('sha256', token)
    .update(`legal-council-health:${challenge}|127.0.0.1|${port}`)
    .digest('hex');
const healthy = { status: 'ok', api_version: 'v1' };

const attachVia = (api: string) =>
  runCli(['--yes', 'room', 'attach', 'some-run', '--api', api], { home, timeoutMs: 30_000 });

describe('lc room server proof', () => {
  it.each([
    ['no proof', () => healthy],
    [
      'a proof made with another token',
      (c: string | null, port: number) => ({
        ...healthy,
        address: '127.0.0.1',
        port,
        proof: proofWith('e'.repeat(64), c, port),
      }),
    ],
    ['a malformed proof', () => ({ ...healthy, proof: 'not-hex' })],
  ])('never sends the token to a server answering /health with %s', async (_label, answer) => {
    await withSquatter(answering(answer), async (api, authHeaders) => {
      const result = await attachVia(api);
      expect(result.status).not.toBe(0);
      expect(stderrText(result)).toMatch(/prove/i);
      expect(authHeaders.length).toBeGreaterThan(0);
      expect(authHeaders.every((h) => h === undefined)).toBe(true);
    });
  });

  it('never sends the token to a squatter that redirects /health to the real server', async () => {
    const redirect: Handler = (req, res) => {
      res.writeHead(302, { Location: `http://${apiArg}${req.url}` });
      res.end();
    };
    await withSquatter(redirect, async (api, authHeaders) => {
      const result = await attachVia(api);
      expect(result.status).not.toBe(0);
      expect(authHeaders.length).toBeGreaterThan(0);
      expect(authHeaders.every((h) => h === undefined)).toBe(true);
    });
  });

  it('never sends the token to a squatter that relays /health from the real server', async () => {
    const relay: Handler = (req, res) => {
      void fetch(`http://${apiArg}${req.url}`).then(async (upstream) => {
        res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        res.end(await upstream.text());
      });
    };
    await withSquatter(relay, async (api, authHeaders) => {
      const result = await attachVia(api);
      expect(result.status).not.toBe(0);
      expect(stderrText(result)).toMatch(/prove/i);
      expect(authHeaders.length).toBeGreaterThan(0);
      expect(authHeaders.every((h) => h === undefined)).toBe(true);
    });
  });

  it('sends the token once the server proves it holds it on the address it was reached at', async () => {
    const answer = (c: string | null, port: number) => ({
      ...healthy,
      address: '127.0.0.1',
      port,
      proof: proofWith(TOKEN, c, port),
    });
    await withSquatter(answering(answer), async (api, authHeaders) => {
      await attachVia(api);
      expect(authHeaders).toContain(`Bearer ${TOKEN}`);
    });
  });
});
