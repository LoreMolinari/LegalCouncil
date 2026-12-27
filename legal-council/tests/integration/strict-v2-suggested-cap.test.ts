import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeDb, openDb } from '../../src/db/connection.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { freezeStrictV2Pricing } from '../../src/engine/strict-v2-pricing.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { createCaseRecord } from '../../src/services/cases.js';
import { editDossier, finalizeCaseDossier } from '../../src/services/dossier.js';
import { estimateRun } from '../../src/services/run-estimate.js';
import { runOutputTokens } from '../../src/services/run-providers.js';
import { setConfigValue } from '../../src/services/settings.js';
import { bindStrictPreparedHttpTransport } from '../../src/services/strict-http-transport.js';
import { deriveStrictProviderCredentialScope } from '../../src/services/strict-provider-credential-scope.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
const key = 'test-key';
const model = 'gpt-6.1-sol';
const directories: string[] = [];

afterEach(() => {
  closeDb();
  vi.useRealTimers();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function suggestedCap(): number {
  const directory = mkdtempSync(join(tmpdir(), 'lc-suggested-cap-'));
  directories.push(directory);
  const db = openDb({ path: join(directory, 'estimate.db') });
  createCaseRecord(db, {
    id: 'case',
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  editDossier(db, 'case', { facts: 'Il convenuto non ha pagato le fatture.' });
  finalizeCaseDossier(db, 'case');
  setConfigValue(db, 'default_provider', 'openai');
  setConfigValue(db, 'default_model', model);
  const cap = estimateRun(db, 'case', {
    procedureId: 'civil_ordinary',
    nRuns: 1,
  }).suggested_cap_usd;
  closeDb();
  return cap;
}

/** A provider that answers every call with a small, catalog-priced usage. */
async function mockPricedProvider(): Promise<{ url: string; server: http.Server }> {
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          model,
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Atto.' } }],
          usage: { prompt_tokens: 900, completion_tokens: 300, total_tokens: 1200 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server address');
  return { url: `http://127.0.0.1:${address.port}/v1`, server };
}

describe('the default suggested cap for an expensive model', () => {
  it('lets a bounded run complete instead of refusing its first call', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
    const cap = suggestedCap();
    const directory = mkdtempSync(join(tmpdir(), 'lc-suggested-cap-run-'));
    directories.push(directory);
    const { db, input } = strictV2InitialFixture(join(directory, 'history.sqlite'));
    const { url, server } = await mockPricedProvider();
    try {
      const scope = deriveStrictProviderCredentialScope({
        provider: 'openai',
        baseUrl: url,
        apiKey: key,
      });
      const policy = freezeStrictV2Pricing({
        provider: 'openai',
        model,
        validFrom: '2026-10-25',
        validThrough: '2027-01-23',
        maxInputTokens: 300_000,
        maxOutputTokens: runOutputTokens(model),
        cacheMode: 'included-in-input-no-storage',
      });
      if (!policy.ok) throw new Error(policy.reason);
      const pricing = {
        version: 'token-v1' as const,
        inputUsdPerMillion: policy.value.inputUsdPerMillion,
        outputUsdPerMillion: policy.value.outputUsdPerMillion,
        policy: { ...policy.value, sourceUrls: [...policy.value.sourceUrls] },
      };
      const run = input.snapshot.run;
      input.snapshot.pricing = pricing;
      run.pricing = pricing;
      run.root.cost_cap_usd = cap;
      run.root.started_at = '2026-10-25T00:00:00Z';
      run.children[0].started_at = '2026-10-25T00:00:00Z';
      db.prepare('UPDATE runs SET cost_cap_usd = ?').run(cap);
      Object.assign(run.provider, {
        baseUrl: url,
        model,
        maxTokens: runOutputTokens(model),
        maxTokensField: 'max_completion_tokens',
        credentialScope: scope,
      });
      for (const act of ['reply', 'rejoinder', 'closing'])
        run.procedure.phases[0].turns.push({ actor: 'a', act, when: 'true' });
      const machine = createMachineState(run.procedure, run.root.profile, []);
      machine.status = 'running';
      input.checkpoints[0].machine = save(machine, 0);
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const { store, writes } = createStrictV2WorkerStore(
        {
          db,
          generation: 1,
          processIdentity: owner.processIdentity,
          handshakeNonceId: owner.handshakeId,
          requireDispatchBound: true,
        },
        { engineRevision: 'strict-worker-v1', pricingVersion: 'token-v1', credentialScope: scope },
        owner,
      );
      const transports: ReturnType<typeof bindStrictPreparedHttpTransport>[] = [];
      const result = await runStrictWorker({
        owner,
        lease: { rootId: 'root', epoch: 1 },
        store,
        writes,
        boundedDispatch: { tokensPerByte: 1, framingTokens: 100 },
        trusted: {
          validate: () => true as const,
          bind: (snapshot: Parameters<typeof bindStrictPreparedHttpTransport>[0]) => {
            const transport = bindStrictPreparedHttpTransport(snapshot, key);
            transports.push(transport);
            return transport;
          },
        },
      });
      await Promise.all(transports.map((transport) => transport.close()));
      expect(result.status).toBe('completed');
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(4);
    } finally {
      db.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
