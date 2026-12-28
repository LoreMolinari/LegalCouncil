/**
 * End to end: the real `lc serve` process, started and stopped twice in a temporary
 * HOME. Checks that data, the API token and interrupted-run recovery survive restarts.
 * No provider calls are made.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { applyDurableSchema } from '../../src/db/durable-schema.js';
import { claimStrictV2Parent } from '../../src/db/strict-v2-parent-claim.js';
import { admitStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-admission.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from '../db/strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const ROOT = resolve(__dirname, '../..');
const CLI = join(ROOT, 'dist/cli/index.js');

let home: string;
let port: number;
let base: string;
let token: string;
let server: ChildProcess | undefined;

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const value = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolvePort(value));
    });
  });
}

async function startServer(): Promise<string> {
  let output = '';
  const child = spawn(process.execPath, [CLI, 'serve', '--port', String(port)], {
    env: { ...process.env, HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (chunk) => (output += String(chunk)));
  child.stderr?.on('data', (chunk) => (output += String(chunk)));
  server = child;

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/v1/health`);
      if (res.ok) return output;
    } catch {
      // not listening yet
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(`lc serve did not start:\n${output}`);
}

async function stopServer(): Promise<void> {
  const child = server;
  if (!child || child.exitCode !== null) return;
  await new Promise<void>((resolveExit) => {
    child.once('exit', () => resolveExit());
    child.kill('SIGTERM');
  });
  server = undefined;
}

async function api(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ||
      method === 'POST' ||
      method === 'PUT' ||
      method === 'PATCH' ||
      method === 'DELETE'
        ? { 'Content-Type': 'application/json' }
        : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'lc-e2e-home-'));
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
}, 120_000);

afterAll(async () => {
  await stopServer();
  rmSync(home, { recursive: true, force: true });
});

describe('lc serve across restarts', () => {
  it('keeps cases, documents and the token after a restart', async () => {
    await startServer();
    token = readFileSync(join(home, '.legal-council', 'api-token'), 'utf8').trim();
    expect(token).toHaveLength(64);

    const created = await api('POST', '/cases', {
      id: 'e2e-case',
      name: 'Causa di prova',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    expect(created.status).toBe(201);

    const uploaded = await api('POST', '/cases/e2e-case/documents', {
      filename: 'atto.txt',
      side: 'attore',
      classification: 'claim',
      content_base64: Buffer.from('Atto del 15/01/2024, art. 1453 c.c.').toString('base64'),
    });
    expect(uploaded.status).toBe(201);

    await stopServer();

    await startServer();
    const token2 = readFileSync(join(home, '.legal-council', 'api-token'), 'utf8').trim();
    expect(token2).toBe(token);

    const after = await api('GET', '/cases/e2e-case');
    expect(after.status).toBe(200);
    expect(after.json.case.name).toBe('Causa di prova');

    const docs = await api('GET', '/cases/e2e-case/documents');
    expect(docs.json.documents.map((d: { filename: string }) => d.filename)).toEqual(['atto.txt']);
  }, 60_000);

  it('marks a run left running by a dead process as errored at the next start', async () => {
    await stopServer();
    const dbPath = join(home, '.legal-council', 'legal-council.db');
    const raw = new Database(dbPath);
    raw
      .prepare(
        "INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json, status, owner_pid, cost_cap_usd) VALUES ('crashed-run', 'e2e-case', 'civil_ordinary', '1', 1, '[]', 'running', 2147483640, 5)",
      )
      .run();
    raw.close();

    const output = await startServer();
    expect(output).toMatch(/Marked 1 interrupted simulation/);

    const run = await api('GET', '/runs/crashed-run');
    expect(run.json.run.status).toBe('errored');
    expect(run.json.run.error_message).toMatch(/interrupted/);
  }, 60_000);

  it('names a run whose reservation outlived its process, with its id and cap only', async () => {
    await stopServer();
    const dbPath = join(home, '.legal-council', 'legal-council.db');
    const raw = new Database(dbPath);
    try {
      raw.pragma('foreign_keys = ON');
      applyDurableSchema(raw);
      // The durable claim names another owner, so recovery cannot prove it dead and keeps the cap.
      raw.exec(`INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json,
          status, owner_pid, cost_cap_usd)
        VALUES ('held-run', 'e2e-case', 'civil_ordinary', '1', 1, '[]', 'running', 2147483640, 7.5);
        INSERT INTO durable_roots VALUES ('held-run', '{}', 0, 1, 'old', 2147483641, 0)`);
    } finally {
      raw.close();
    }

    const output = await startServer();
    expect(output).toMatch(
      /1 simulation\(s\) still hold their budget reservation[^\n]*\n {2}held-run: cap 7\.5 USD\n/,
    );
    expect(output).toMatch(/Simulations that keep their reservation" in docs\/troubleshooting\.md/);
    expect(output).toMatch(/run: lc runs release <run-id>/);
    expect(output).not.toMatch(/e2e-case/);
    const run = await api('GET', '/runs/held-run');
    expect(run.json.run.status).toBe('running');
    await stopServer();
    rmSync(dbPath, { force: true });
  }, 60_000);

  it('abandons a proven unbound admission at startup while retaining its reservation', async () => {
    await stopServer();
    const dbPath = join(home, '.legal-council', 'legal-council.db');
    rmSync(dbPath, { force: true });
    const { db, input } = strictV2InitialFixture(dbPath);
    const inputs = {
      compatibility: {
        engineRevision: 'strict-worker-v1' as const,
        pricingVersion: 'token-v1' as const,
        credentialScope: 'account:1',
      },
      validate: validateStrictV2History,
      generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
      validateGenerations: validateStrictV2GenerationPolicy,
    };
    try {
      publishAcceptedActorHistory(db, input);
      const preview = previewStrictV2(
        db,
        'root',
        inputs.compatibility,
        inputs.validate,
        readStrictV2AdmissionBudget,
        inputs.generations,
        inputs.validateGenerations,
      );
      const claim = claimStrictV2Parent(db, 'root');
      try {
        admitStrictV2Prespawn(
          db,
          {
            version: 2,
            rootId: 'root',
            requestId: 'request',
            previewToken: preview.previewToken,
            approvedCapUsd: 2,
            confirmCost: true,
            acknowledgeUncertainCharges: true,
          },
          { ...inputs, parentClaim: claim },
          readStrictV2AdmissionBudget,
        );
      } finally {
        claim.release();
      }
    } finally {
      db.close();
    }
    await startServer();
    const observed = new Database(dbPath, { readonly: true });
    try {
      expect(
        observed.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
      ).toBe('abandoned');
      expect(
        observed.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get(),
      ).toEqual({
        status: 'running',
        cost_cap_usd: 2,
      });
      expect(
        observed.prepare('SELECT count(*) FROM strict_v2_spawn_capability_bindings').pluck().get(),
      ).toBe(0);
    } finally {
      observed.close();
    }
  }, 60_000);
});
