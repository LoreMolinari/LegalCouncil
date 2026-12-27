import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { setAppState } from '../../src/db/app-state.js';
import { readVerifiedStrictV2FinalSettlement } from '../../src/db/strict-v2-final-settlement.js';
import { freezeStrictV2Pricing } from '../../src/engine/strict-v2-pricing.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { verifyStrictV2FinalSettlement } from '../../src/engine/strict-validator-v2-settlement.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { startProductionStrictV2ConfiguredLaunch } from '../../src/services/run-spawn.js';
import { deriveStrictProviderCredentialScope } from '../../src/services/strict-provider-credential-scope.js';
import { superviseStrictV2ConfiguredLaunch } from '../../src/services/strict-v2-configured-supervisor.js';
import * as preparation from '../../src/services/strict-v2-configured-preparation.js';
import * as exitWorker from '../../src/services/strict-v2-exit.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const key = 'sk-direct-supervisor-test';
const generations = { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('configured direct supervisor settlement over local HTTP', () => {
  it.each([
    'success',
    'launch-success',
    'failed-response',
    'launch-failed',
    'settlement-conflict',
  ] as const)(
    'handles %s without releasing an uncertain reservation',
    async (scenario) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-direct-supervisor-'));
      const path = join(directory, 'run.sqlite');
      const { db, input } = strictV2InitialFixture(path);
      let calls = 0;
      const server = http.createServer((request, response) => {
        request.resume();
        request.on('end', () => {
          calls++;
          response.writeHead(
            scenario === 'failed-response' || scenario === 'launch-failed' ? 503 : 200,
            {
              'content-type': 'application/json',
            },
          );
          response.end(
            JSON.stringify({
              model: 'gpt-6-astra',
              choices: [
                { finish_reason: 'stop', message: { role: 'assistant', content: 'answer' } },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }),
          );
        });
      });
      try {
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing server address');
        const baseUrl = `http://127.0.0.1:${address.port}/v1`;
        const scope = deriveStrictProviderCredentialScope({
          provider: 'openai',
          baseUrl,
          apiKey: key,
        });
        const date = new Date().toISOString().slice(0, 10);
        const policy = freezeStrictV2Pricing({
          provider: 'openai',
          model: 'gpt-6-astra',
          validFrom: date,
          validThrough: date,
          maxInputTokens: 10_000,
          maxOutputTokens: 100,
          cacheMode: 'included-in-input-no-storage',
        });
        if (!policy.ok) throw new Error(policy.reason);
        const pricing = {
          version: 'token-v1' as const,
          inputUsdPerMillion: policy.value.inputUsdPerMillion,
          outputUsdPerMillion: policy.value.outputUsdPerMillion,
          policy: { ...policy.value, sourceUrls: [...policy.value.sourceUrls] },
        };
        input.snapshot.pricing = pricing;
        input.snapshot.run.pricing = pricing;
        input.snapshot.run.root.started_at = `${date}T00:00:00Z`;
        input.snapshot.run.children[0].started_at = `${date}T00:00:00Z`;
        input.snapshot.run.children[0].id = 'root-1';
        input.checkpoints[0].childId = 'root-1';
        db.prepare("UPDATE runs SET id = 'root-1' WHERE id = 'child'").run();
        Object.assign(input.snapshot.run.provider, {
          baseUrl,
          model: 'gpt-6-astra',
          maxTokensField: 'max_completion_tokens',
          credentialScope: scope,
        });
        if (scenario === 'settlement-conflict')
          db.exec(`CREATE TRIGGER reject_direct_supervisor_settlement BEFORE UPDATE OF status ON runs
            WHEN NEW.id = 'root' AND NEW.status = 'completed'
            BEGIN SELECT RAISE(ABORT, 'settlement fault'); END`);
        vi.stubEnv('OPENAI_API_KEY', key);
        const spawnWorker = exitWorker.spawnStrictV2HandshakenExitWorker;
        vi.spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker').mockImplementation(
          (binding, command, _args, options, timeout, startup, gated, graceful) =>
            spawnWorker(
              binding,
              command,
              [
                fileURLToPath(
                  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
                ),
                fileURLToPath(
                  new URL('./strict-v2-direct-supervisor-http-worker.ts', import.meta.url),
                ),
                path,
              ],
              options,
              timeout,
              startup,
              gated,
              graceful,
            ),
        );
        const prepared = {
          snapshot: input.snapshot,
          checkpoints: input.checkpoints,
          pricingPolicy: policy.value,
          expectedStoredCapUsd: input.snapshot.run.root.cost_cap_usd,
        };
        const registry = new LaunchRegistry();
        if (scenario === 'launch-success' || scenario === 'launch-failed') {
          setAppState(db, 'config.default_provider', 'openai');
          vi.spyOn(preparation, 'prepareStrictV2ConfiguredLaunch').mockResolvedValue(prepared);
          const launch = await startProductionStrictV2ConfiguredLaunch(
            db,
            'root',
            { registry },
            'openai',
          );
          if (scenario === 'launch-success') {
            const outcome = await launch.done;
            expect(outcome).toMatchObject({
              runId: 'root',
              status: 'completed',
              total_spend_usd: expect.any(Number),
              outcome_count: 1,
              error_message: null,
            });
            expect(outcome.total_spend_usd).toBeGreaterThan(0);
            expect(sumRunningCaps(db)).toBe(0);
          } else {
            await expect(launch.done).rejects.toThrow(/reservation remains held/);
            expect(sumRunningCaps(db)).toBe(2);
            expect(
              db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get(),
            ).toBe(0);
          }
          expect(calls).toBe(1);
          expect(registry.has('root')).toBe(false);
          return;
        }
        const launch = superviseStrictV2ConfiguredLaunch(registry, db, prepared, {
          tokensPerByte: 1,
          framingTokens: 100,
        });
        expect(await launch.startup).toEqual({ status: 'accepted' });
        const result = await launch.done;
        expect(calls).toBe(1);
        expect(registry.has('root')).toBe(false);
        if (scenario === 'success') {
          expect(result.status).toBe('settled');
          if (result.status !== 'settled') throw new Error('Settlement missing');
          expect(result.workerStatus).toBe('completed');
          expect(result.spendUsd).toBeGreaterThan(0);
          expect(sumRunningCaps(db)).toBe(0);
          expect(
            readVerifiedStrictV2FinalSettlement(
              db,
              'root',
              generations,
              verifyStrictV2FinalSettlement,
              scope,
            ),
          ).toMatchObject({ status: 'completed', spendUsd: result.spendUsd });
        } else {
          expect(result).toEqual({
            status: 'reservation_retained',
            reason: scenario === 'failed-response' ? 'child_failed' : 'settlement_unconfirmed',
          });
          expect(sumRunningCaps(db)).toBe(2);
          expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get('root')).toBe(
            'running',
          );
          expect(db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(
            0,
          );
        }
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
        db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );
});
