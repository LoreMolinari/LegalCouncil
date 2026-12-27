import http from 'node:http';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { freezeStrictV2ProxyPricing } from '../../src/engine/strict-v2-pricing.js';
import { historicalStrictV2ProxyRates } from '../../src/engine/strict-v2-proxy-pricing-history.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { deriveStrictProviderCredentialScope } from '../../src/services/strict-provider-credential-scope.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import { runStrictV2OwnedConfiguredLifecycle } from '../../src/services/strict-v2-owned-configured-lifecycle.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const key = 'test-configured-resume-key';
const owner = { pid: process.pid, processIdentity: 'resume-owner', handshakeId: 'resume-nonce' };
const servers: http.Server[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.closeAllConnections();
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
});

describe('owned configured resume lifecycle', () => {
  it.each(['success', 'credential', 'cap'] as const)(
    'continues a verified generation with %s without repeating the first call',
    async (scenario) => {
      const { db, input } = strictV2InitialFixture();
      let calls = 0;
      const server = http.createServer((request, response) => {
        calls++;
        request.resume();
        request.on('end', () => {
          response.writeHead(200, { 'x-litellm-response-cost': '0.1' });
          response.end(
            JSON.stringify({
              model: 'proxy-alias',
              choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'next' } }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }),
          );
        });
      });
      servers.push(server);
      try {
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing server address');
        const baseUrl = `http://127.0.0.1:${address.port}/v1`;
        const date = new Date().toISOString().slice(0, 10);
        const scope = deriveStrictProviderCredentialScope({
          provider: 'litellm',
          baseUrl,
          apiKey: key,
        });
        const policy = freezeStrictV2ProxyPricing({
          provider: 'litellm',
          model: 'proxy-alias',
          validFrom: date,
          validThrough: date,
          maxInputTokens: 10000,
          maxOutputTokens: 100,
          cacheMode: 'included-in-input-no-storage',
        });
        if (!policy.ok) throw new Error(policy.reason);
        const rates = historicalStrictV2ProxyRates(policy.value);
        if (!rates) throw new Error('Missing historical proxy rates');
        const pricing = {
          version: 'token-v1' as const,
          ...rates,
          policy: { ...policy.value },
        };
        const firstCost = scenario === 'cap' ? 1.999999 : rates.inputUsdPerMillion / 1000000;
        input.snapshot.pricing = pricing;
        input.snapshot.run.pricing = pricing;
        input.snapshot.run.root.started_at = `${date}T00:00:00Z`;
        input.snapshot.run.children[0].started_at = `${date}T00:00:00Z`;
        Object.assign(input.snapshot.run.provider, {
          provider: 'litellm',
          baseUrl,
          model: 'proxy-alias',
          credentialScope: scope,
        });
        input.snapshot.run.procedure.phases[0].turns.push({
          actor: 'a',
          act: 'reply',
          when: 'true',
        });
        const machine = createMachineState(
          input.snapshot.run.procedure,
          input.snapshot.run.root.profile,
          [],
        );
        machine.status = 'running';
        input.checkpoints[0].machine = save(machine, 0);
        const binding = {
          engineRevision: 'strict-worker-v1' as const,
          pricingVersion: 'token-v1' as const,
          credentialScope: scope,
        };
        strictV2Write(db, () => createStrictV2InitialHistory(db, input));
        const firstOwner = {
          pid: process.pid,
          processIdentity: 'test-process',
          handshakeId: 'nonce',
        };
        const first = createStrictV2WorkerStore(
          {
            db,
            generation: 1,
            processIdentity: firstOwner.processIdentity,
            handshakeNonceId: firstOwner.handshakeId,
          },
          binding,
          firstOwner,
        );
        const firstResult = await runStrictWorker({
          owner: firstOwner,
          lease: { rootId: 'root', epoch: 1 },
          ...first,
          boundedDispatch: { tokensPerByte: 1, framingTokens: 100 },
          trusted: {
            validate: () => true,
            bind: () => {
              const body = '{}';
              return {
                prepare: () =>
                  Object.freeze({
                    body,
                    bodySha256: createHash('sha256').update(body).digest('hex'),
                    requestBytes: Buffer.byteLength(body),
                    costUpperBoundUsd: null,
                    proxyCostEstimateUsd: 0.001,
                  }),
                callPrepared: async () => ({
                  content: 'first',
                  isAiGenerated: true,
                  tokens: { input: 1, output: 0, total: 1, source: 'provider' },
                  costUsd: firstCost,
                  costComplete: true,
                }),
                drain: async () => {},
              };
            },
          },
          interruptAfterCheckpoint: (checkpoint) => checkpoint.machine.turnsTaken === 1,
        });
        expect(firstResult.status).toBe('interrupted');
        publishStrictV2Drain(db, {
          rootId: 'root',
          generation: 1,
          workerPid: firstOwner.pid,
          processIdentity: firstOwner.processIdentity,
          handshakeNonceId: firstOwner.handshakeId,
          transportDrained: true,
        });
        vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', '10');
        const preview = previewStrictV2(
          db,
          'root',
          binding,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
        );
        expect(preview.replayValid).toBe(true);
        const approval = {
          version: 2 as const,
          rootId: 'root',
          requestId: `resume-${scenario}`,
          previewToken: preview.previewToken,
          approvedCapUsd: 2,
          confirmCost: true as const,
          acknowledgeUncertainCharges: true as const,
        };
        vi.stubEnv('LITELLM_API_KEY', scenario === 'credential' ? 'wrong-key' : key);
        const assertHeld = vi.fn();
        const releaseAfterDrain = vi.fn();
        const child = {
          rootId: 'root',
          generation: 2,
          owner,
          handoff: {
            evidence: { ...owner, rootId: 'root', generation: 2 },
            databaseIdentity: `resume-${scenario}`,
            assertHeld,
            releaseAfterDrain,
          },
          reserve: () => {
            const admission = admitExperimentalStrictV2(
              db,
              approval,
              {
                compatibility: binding,
                validate: validateStrictV2History,
                generations: {
                  replay: replayStrictV2Generations,
                  verify: verifyStrictV2GenerationHistory,
                },
                owner: {
                  processIdentity: owner.processIdentity,
                  handshakeNonceId: owner.handshakeId,
                },
                operationId: `resume-${scenario}`,
              },
              readStrictV2AdmissionBudget,
            );
            expect(admission.receipt.code).toBe('accepted');
            expect(admission).toMatchObject({
              replayed: false,
              receipt: { decision: 'accepted', generation: 2 },
            });
          },
        };
        const result = await runStrictV2OwnedConfiguredLifecycle(
          db,
          child,
          scope,
          { tokensPerByte: 1, framingTokens: 100 },
          new AbortController().signal,
        );
        expect(result.status).toBe(
          scenario === 'success' ? 'completed' : scenario === 'cap' ? 'stopped_at_cap' : 'error',
        );
        expect(calls).toBe(scenario === 'success' ? 1 : 0);
        expect(() =>
          strictV2WorkerWrites({
            db,
            generation: 1,
            processIdentity: firstOwner.processIdentity,
            handshakeNonceId: firstOwner.handshakeId,
          }).verifyLease(firstOwner, { rootId: 'root', epoch: 1 }),
        ).toThrow();
        expect(releaseAfterDrain).toHaveBeenCalledTimes(scenario === 'credential' ? 0 : 1);
        expect(
          db.prepare('SELECT generation, state FROM strict_v2_attempts ORDER BY generation').all(),
        ).toEqual([
          { generation: 1, state: 'drained' },
          { generation: 2, state: scenario === 'credential' ? 'active' : 'drained' },
        ]);
        expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(
          scenario === 'success' ? 2 : 1,
        );
        expect(db.prepare('SELECT cost_usd FROM cost_events ORDER BY rowid').pluck().all()).toEqual(
          scenario === 'success' ? [firstCost, 0.1] : [firstCost],
        );
        expect(sumRunningCaps(db)).toBe(2);
      } finally {
        db.close();
      }
    },
  );

  it('rejects a mismatched generation or owner before reserving', async () => {
    const { db } = strictV2InitialFixture();
    try {
      const reserve = vi.fn();
      const child = {
        rootId: 'root',
        generation: 2,
        owner,
        handoff: {
          evidence: { ...owner, rootId: 'root', generation: 1 },
          databaseIdentity: 'mismatch',
          assertHeld: vi.fn(),
          releaseAfterDrain: vi.fn(),
        },
        reserve,
      };
      await expect(
        runStrictV2OwnedConfiguredLifecycle(
          db,
          child,
          'scope',
          { tokensPerByte: 1, framingTokens: 100 },
          new AbortController().signal,
        ),
      ).rejects.toThrow(/handoff binding invalid/);
      child.handoff.evidence.generation = 2;
      child.handoff.evidence.handshakeId = 'wrong';
      await expect(
        runStrictV2OwnedConfiguredLifecycle(
          db,
          child,
          'scope',
          { tokensPerByte: 1, framingTokens: 100 },
          new AbortController().signal,
        ),
      ).rejects.toThrow(/persisted binding unavailable/);
      expect(reserve).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });
});
