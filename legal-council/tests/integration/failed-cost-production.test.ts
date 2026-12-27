import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { closeDb, openDb } from '../../src/db/connection.js';
import { listCostEventRows } from '../../src/db/cost-events.js';
import { getRunById } from '../../src/db/runs.js';
import { OpenAICompatibleAgentProvider } from '../../src/engine/turn-resolution.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { createRunRecord } from '../../src/services/run-coordinator.js';
import { startLegacyLaunch as startLaunch } from '../helpers/legacy-launch.js';
import { providerFromSettings } from '../../src/services/run-providers.js';
import { setConfigValue } from '../../src/services/settings.js';
import { createCaseRecord } from '../../src/services/cases.js';
import { editDossier, finalizeCaseDossier } from '../../src/services/dossier.js';

let dir: string;
let db: Database.Database;
let registry: LaunchRegistry;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lc-failed-cost-'));
  db = openDb({ path: join(dir, 'test.db') });
  registry = new LaunchRegistry();
  createCaseRecord(db, {
    id: 'case',
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  editDossier(db, 'case', { facts: 'Fatti del caso.' });
  finalizeCaseDossier(db, 'case');
  setConfigValue(db, 'global_budget_usd', '100');
});
afterEach(() => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
});

async function serverFor(
  reply: (response: ServerResponse, attempt: number) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  let count = 0;
  const server = createServer((_request, response) => reply(response, ++count));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No server address');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

function failed(res: ServerResponse, cost: string | undefined): void {
  res.writeHead(503, {
    ...(cost === undefined ? {} : { 'x-litellm-response-cost': cost }),
    'retry-after': '0',
  });
  res.end('busy');
}

describe('failed call accounting through launch and file-backed SQLite', () => {
  it('preserves production legacy retries and accounts for each billed failure', async () => {
    let calls = 0;
    const server = await serverFor((res) => {
      calls++;
      failed(res, '1.25');
    });
    try {
      setConfigValue(db, 'default_provider', 'litellm');
      // A cheap catalog model, so the cap of 1 covers one strict call at creation.
      setConfigValue(db, 'default_model', 'gpt-6-luna');
      setConfigValue(db, 'litellm_base_url', server.url);
      const run = createRunRecord(db, 'case', {
        procedureId: 'civil_ordinary',
        nRuns: 3,
        capUsd: 1,
      });
      const outcome = await (
        await startLaunch(db, run.id, {
          registry,
          provider: providerFromSettings(db),
          maxConcurrency: 1,
        })
      ).done;
      expect(outcome.status).toBe('errored');
      expect(outcome.total_spend_usd).toBe(5);
      expect(calls).toBe(4);
      expect(listCostEventRows(db, `${run.id}-1`)).toMatchObject([
        { cost_usd: 5, input_tokens: null, output_tokens: null },
      ]);
      expect(listCostEventRows(db, `${run.id}-2`)).toHaveLength(0);
      closeDb();
      db = openDb({ path: join(dir, 'test.db') });
      expect(getRunById(db, run.id)?.status).toBe('errored');
      expect(listCostEventRows(db, `${run.id}-1`)[0].cost_usd).toBe(5);
    } finally {
      await server.close();
    }
  });

  it('persists accumulated retry charges on a final failure for an explicitly retrying provider', async () => {
    let calls = 0;
    const server = await serverFor((res) => {
      calls++;
      failed(res, calls === 1 ? '0.125' : '0.25');
    });
    try {
      const provider = new OpenAICompatibleAgentProvider({
        label: 'test',
        model: 'test',
        baseUrl: server.url,
        maxRetries: 1,
        baseDelayMs: 0,
      });
      const run = createRunRecord(db, 'case', {
        procedureId: 'civil_ordinary',
        nRuns: 2,
        capUsd: 5,
      });
      const outcome = await (
        await startLaunch(db, run.id, { registry, provider, maxConcurrency: 1 })
      ).done;
      expect(outcome.status).toBe('errored');
      expect(outcome.total_spend_usd).toBe(0.375);
      expect(calls).toBe(2);
      expect(listCostEventRows(db, `${run.id}-1`)).toMatchObject([{ cost_usd: 0.375 }]);
      expect(listCostEventRows(db, `${run.id}-2`)).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('includes failed retry charges in a later success and checks the cap before another call', async () => {
    let calls = 0;
    const server = await serverFor((res) => {
      calls++;
      if (calls === 1) return failed(res, '0.75');
      res.writeHead(200, { 'content-type': 'application/json', 'x-litellm-response-cost': '0.5' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'Atto simulato.' } }] }));
    });
    try {
      const provider = new OpenAICompatibleAgentProvider({
        label: 'test',
        model: 'test',
        baseUrl: server.url,
        maxRetries: 1,
        baseDelayMs: 0,
      });
      const run = createRunRecord(db, 'case', {
        procedureId: 'civil_ordinary',
        nRuns: 2,
        capUsd: 1,
      });
      const outcome = await (
        await startLaunch(db, run.id, { registry, provider, maxConcurrency: 1 })
      ).done;
      expect(outcome.status).toBe('stopped_at_cap');
      expect(outcome.total_spend_usd).toBe(1.25);
      expect(calls).toBe(2);
      expect(listCostEventRows(db, `${run.id}-1`)).toMatchObject([{ cost_usd: 1.25 }]);
    } finally {
      await server.close();
    }
  });

  it('retains a billed failure even if the cost notification throws', async () => {
    let calls = 0;
    let notifications = 0;
    const server = await serverFor((res) => {
      calls++;
      failed(res, '0.4');
    });
    try {
      const provider = new OpenAICompatibleAgentProvider({
        label: 'test',
        model: 'test',
        baseUrl: server.url,
        singleAttempt: true,
      });
      const run = createRunRecord(db, 'case', {
        procedureId: 'civil_ordinary',
        nRuns: 2,
        capUsd: 5,
      });
      const outcome = await (
        await startLaunch(db, run.id, {
          registry,
          provider,
          maxConcurrency: 1,
          onCost: () => {
            notifications++;
            throw new Error('listener failed');
          },
        })
      ).done;
      expect(outcome.status).toBe('errored');
      expect(outcome.total_spend_usd).toBe(0.4);
      expect(listCostEventRows(db, `${run.id}-1`)).toMatchObject([{ cost_usd: 0.4 }]);
      expect(notifications).toBe(1);
      expect(calls).toBe(1);
    } finally {
      await server.close();
    }
  });

  it('records an empty-message child failure and drains its concurrent sibling', async () => {
    let release!: () => void;
    let failed!: () => void;
    const sibling = new Promise<void>((resolve) => {
      release = resolve;
    });
    const observed = new Promise<void>((resolve) => {
      failed = resolve;
    });
    let calls = 0;
    const provider = {
      getName: () => 'fake',
      close: () => {},
      callAgent: async () => {
        if (++calls === 1) {
          await sibling;
          return { content: 'Atto', isAiGenerated: true, costUsd: 0.5 };
        }
        throw new Error('');
      },
    };
    const run = createRunRecord(db, 'case', {
      procedureId: 'civil_ordinary',
      nRuns: 3,
      capUsd: 10,
    });
    const handle = await startLaunch(db, run.id, {
      registry,
      provider,
      maxConcurrency: 2,
      onProgress: (event) => {
        if (event.type === 'run_errored') failed();
      },
    });
    try {
      await observed;
      expect(registry.has(run.id)).toBe(true);
      expect(getRunById(db, run.id)?.status).toBe('running');
    } finally {
      release();
    }
    const outcome = await handle.done;
    expect(outcome.status).toBe('errored');
    expect(getRunById(db, run.id)?.status).toBe('errored');
    expect(outcome.total_spend_usd).toBe(0.5);
    expect(calls).toBe(2);
    expect(listCostEventRows(db, `${run.id}-3`)).toHaveLength(0);
  });

  it.each([
    { label: 'positive', cost: '2', expected: 2 },
    { label: 'zero', cost: '0', expected: 0 },
    { label: 'missing', cost: undefined, expected: 0 },
  ])(
    'drains an in-flight sibling after a $label-cost failure without dispatching another actor or child',
    async ({ cost, expected }) => {
      let calls = 0;
      let held: ServerResponse | undefined;
      let bothArrived!: () => void;
      let failureObserved!: (runId: string) => void;
      const observed = new Promise<string>((resolve) => {
        failureObserved = resolve;
      });
      const ready = new Promise<void>((resolve) => {
        bothArrived = resolve;
      });
      const server = await serverFor((res) => {
        calls++;
        if (calls === 1) {
          held = res;
          return;
        }
        if (calls === 2) {
          failed(res, cost);
          bothArrived();
          return;
        }
        failed(res, '10');
      });
      try {
        const provider = new OpenAICompatibleAgentProvider({
          label: 'test',
          model: 'test',
          baseUrl: server.url,
          singleAttempt: true,
        });
        const run = createRunRecord(db, 'case', {
          procedureId: 'civil_ordinary',
          nRuns: 3,
          capUsd: 10,
        });
        const handle = await startLaunch(db, run.id, {
          registry,
          provider,
          maxConcurrency: 2,
          onProgress: (event) => {
            if (event.type === 'run_errored') failureObserved(event.run_id);
          },
        });
        await ready;
        const failedChild = await observed;
        expect([`${run.id}-1`, `${run.id}-2`]).toContain(failedChild);
        expect(registry.has(run.id)).toBe(true);
        expect(listCostEventRows(db, failedChild).map((row) => row.cost_usd)).toEqual(
          expected > 0 ? [expected] : [],
        );
        expect(held).toBeDefined();
        held!.writeHead(200, {
          'content-type': 'application/json',
          'x-litellm-response-cost': '0.5',
        });
        held!.end(JSON.stringify({ choices: [{ message: { content: 'Atto simulato.' } }] }));
        const outcome = await handle.done;
        expect(outcome.status).toBe('errored');
        expect(outcome.total_spend_usd).toBe(expected + 0.5);
        expect(calls).toBe(2);
        expect(listCostEventRows(db, `${run.id}-3`)).toHaveLength(0);
      } finally {
        await server.close();
      }
    },
  );
});
