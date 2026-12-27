import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { applyMigrations } from '../../src/db/migrations.js';
import { createApiServer, type ApiServer } from '../../src/api/server.js';
import * as exitWorker from '../../src/services/strict-v2-exit.js';

const TOKEN = 'b'.repeat(64);
const CASE_ID = 'launch-destination-case';
const SAMPLE_TEXT =
  'Il ricorrente chiede il pagamento di 10.000 euro per inadempimento contrattuale.';
const ENV_NAMES = [
  'LC_CONFIG_DEFAULT_PROVIDER',
  'LC_CONFIG_DEFAULT_MODEL',
  'LC_CONFIG_LITELLM_BASE_URL',
  'LC_CONFIG_GLOBAL_BUDGET_USD',
  'LITELLM_API_KEY',
] as const;

let directory: string;
let db: Database.Database;
let api: ApiServer;
let apiBase: string;
let spawned: ReturnType<typeof vi.spyOn>;
let savedEnv: Array<readonly [string, string | undefined]>;

async function request(method: string, path: string, body?: unknown) {
  const response = await fetch(`${apiBase}${path}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : undefined };
}

async function pendingRun(): Promise<string> {
  await request('POST', '/cases', {
    id: CASE_ID,
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  await request('POST', `/cases/${CASE_ID}/documents`, {
    filename: 'base.txt',
    side: 'attore',
    classification: 'claim',
    content_base64: Buffer.from(SAMPLE_TEXT).toString('base64'),
  });
  await request('POST', `/cases/${CASE_ID}/dossier/draft`, { mode: 'local' });
  expect((await request('POST', `/cases/${CASE_ID}/dossier/finalize`)).status).toBe(200);
  const created = await request('POST', `/cases/${CASE_ID}/runs`, {
    procedure_id: 'civil_ordinary',
    n_runs: 1,
    cost_cap_usd: 1,
  });
  expect(created.status).toBe(201);
  return created.json.run.id as string;
}

beforeEach(async () => {
  savedEnv = ENV_NAMES.map((name) => [name, process.env[name]] as const);
  for (const name of ENV_NAMES) delete process.env[name];
  directory = mkdtempSync(join(tmpdir(), 'api-launch-destination-'));
  db = new Database(join(directory, 'test.sqlite'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('recursive_triggers = ON');
  applyMigrations(db);
  api = createApiServer({ db, token: TOKEN, logger: () => {} });
  apiBase = `${(await api.listen(0, '127.0.0.1')).url}/api/v1`;
  const spawn = exitWorker.spawnStrictV2HandshakenExitWorker;
  spawned = vi
    .spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker')
    .mockImplementation((binding, command, _args, options, timeout, startup, gated, graceful) =>
      spawn(
        binding,
        command,
        [
          fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
          fileURLToPath(
            new URL('../../src/services/strict-v2-supervised-child.ts', import.meta.url),
          ),
        ],
        options,
        timeout,
        startup,
        gated,
        graceful,
      ),
    );
});

afterEach(async () => {
  await api.close();
  vi.restoreAllMocks();
  db.close();
  rmSync(directory, { recursive: true, force: true });
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe('POST /runs/:id/launch confirmed destination', () => {
  it('refuses with 428 and starts nothing when the model changed after confirmation', async () => {
    const runId = await pendingRun();
    process.env.LITELLM_API_KEY = 'destination-test';
    await request('PUT', '/settings', {
      default_provider: 'litellm',
      default_model: 'model-now',
      litellm_base_url: 'http://127.0.0.1:1/v1',
    });

    const res = await request('POST', `/runs/${runId}/launch`, {
      confirm_cost: true,
      expected_provider: 'litellm',
      expected_model: 'model-confirmed',
      expected_base_url: 'http://127.0.0.1:1/v1',
    });

    expect(res.status).toBe(428);
    expect(res.json.error.code).toBe('confirmation_required');
    expect(spawned).not.toHaveBeenCalled();
    expect((await request('GET', `/runs/${runId}`)).json.run.status).toBe('pending');
    const roots = db
      .prepare('SELECT count(*) FROM strict_v2_roots WHERE root_id = ?')
      .pluck()
      .get(runId);
    expect(roots).toBe(0);
  });

  it('refuses with 428 when the LiteLLM URL changed after confirmation', async () => {
    const runId = await pendingRun();
    await request('PUT', '/settings', {
      default_provider: 'litellm',
      default_model: 'model-now',
      litellm_base_url: 'http://127.0.0.1:2/v1',
    });

    const res = await request('POST', `/runs/${runId}/launch`, {
      confirm_cost: true,
      expected_provider: 'litellm',
      expected_model: 'model-now',
      expected_base_url: 'http://127.0.0.1:1/v1',
    });

    expect(res.status).toBe(428);
    expect(spawned).not.toHaveBeenCalled();
  });

  it('requires destination confirmation even when cost is confirmed', async () => {
    const runId = await pendingRun();
    expect((await request('PUT', '/settings', { default_provider: 'mock' })).status).toBe(200);

    const res = await request('POST', `/runs/${runId}/launch`, { confirm_cost: true });

    expect(res.status).toBe(428);
    expect(res.json.error.code).toBe('confirmation_required');
    expect(spawned).not.toHaveBeenCalled();
    expect((await request('GET', `/runs/${runId}`)).json.run.status).toBe('pending');
  });

  it.each([
    ['partial', { expected_provider: 'mock', expected_model: 'mock' }],
    ['null', { expected_provider: null, expected_model: null, expected_base_url: null }],
    ['wrong type', { expected_provider: 'mock', expected_model: 'mock', expected_base_url: 0 }],
  ])('rejects a %s destination confirmation', async (_name, destination) => {
    const runId = await pendingRun();
    expect((await request('PUT', '/settings', { default_provider: 'mock' })).status).toBe(200);

    const res = await request('POST', `/runs/${runId}/launch`, {
      confirm_cost: true,
      ...destination,
    });

    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe('validation_failed');
    expect(spawned).not.toHaveBeenCalled();
    expect((await request('GET', `/runs/${runId}`)).json.run.status).toBe('pending');
  });

  it('launches when the confirmed destination matches the settings', async () => {
    const runId = await pendingRun();
    await request('PUT', '/settings', { default_provider: 'mock' });

    const res = await request('POST', `/runs/${runId}/launch`, {
      confirm_cost: true,
      expected_provider: 'mock',
      expected_model: 'mock',
      expected_base_url: '',
    });

    expect(res.status).toBe(202);
    expect(res.json.run.status).toBe('running');
    expect(spawned).toHaveBeenCalledOnce();
  }, 60_000);
});

describe('POST /runs/:id/stop', () => {
  it('answers 404 for an unknown run', async () => {
    const res = await request('POST', '/runs/nope/stop', {});
    expect(res.status).toBe(404);
    expect(res.json.error.code).toBe('not_found');
  });
});
