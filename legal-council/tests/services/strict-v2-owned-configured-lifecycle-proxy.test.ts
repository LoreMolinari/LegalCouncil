import { createHash } from 'node:crypto';
import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { freezeStrictV2ProxyPricing } from '../../src/engine/strict-v2-pricing.js';
import { historicalStrictV2ProxyRates } from '../../src/engine/strict-v2-proxy-pricing-history.js';
import { deriveStrictProviderCredentialScope } from '../../src/services/strict-provider-credential-scope.js';
import { runStrictV2OwnedConfiguredLifecycle } from '../../src/services/strict-v2-owned-configured-lifecycle.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const key = 'test-proxy-key';
const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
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

describe('owned configured proxy lifecycle', () => {
  it.each(['response', 'failure', 'cap', 'credential'] as const)(
    'preserves proxy accounting and ownership for %s',
    async (scenario) => {
      const { db, input } = strictV2InitialFixture();
      let calls = 0;
      let body = Buffer.alloc(0);
      let receipt: Buffer | undefined;
      const server = http.createServer((request, response) => {
        calls++;
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          body = Buffer.concat(chunks);
          receipt = db
            .prepare("SELECT receipt_bytes FROM strict_v2_call_receipts WHERE phase = 'dispatch'")
            .pluck()
            .get() as Buffer | undefined;
          response.writeHead(scenario === 'failure' ? 503 : 200, {
            'x-litellm-response-cost': scenario === 'failure' ? '0.25' : '1.5',
          });
          response.end(
            JSON.stringify({
              model: 'upstream/model-alias',
              choices: [
                { finish_reason: 'stop', message: { role: 'assistant', content: 'answer' } },
              ],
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
          maxInputTokens: 10_000,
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
        if (scenario === 'cap') {
          input.snapshot.run.root.cost_cap_usd = 0.000001;
          input.snapshot.run.children[0].cost_cap_usd = 0.000001;
          db.prepare('UPDATE runs SET cost_cap_usd = 0.000001').run();
        }
        vi.stubEnv('LITELLM_API_KEY', scenario === 'credential' ? 'wrong-key' : key);
        const assertHeld = vi.fn();
        const releaseAfterDrain = vi.fn();
        const child = {
          rootId: 'root',
          owner,
          handoff: {
            evidence: { ...owner, rootId: 'root', generation: 1 },
            databaseIdentity: `test-${scenario}`,
            assertHeld,
            releaseAfterDrain,
          },
          reserve: () => strictV2Write(db, () => createStrictV2InitialHistory(db, input)),
        };
        const result = await runStrictV2OwnedConfiguredLifecycle(
          db,
          child,
          scope,
          { tokensPerByte: 1, framingTokens: 100 },
          new AbortController().signal,
        );

        if (scenario === 'cap') {
          expect(result.status).toBe('stopped_at_cap');
          if (result.status !== 'stopped_at_cap') throw new Error('Expected cap stop');
          expect(result.children).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                terminal: expect.objectContaining({ status: 'stopped_at_cap' }),
              }),
            ]),
          );
          expect(sumRunningCaps(db)).toBe(0.000001);
          expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(0);
        } else {
          expect(result.status).toBe(
            scenario === 'response'
              ? 'completed'
              : scenario === 'credential'
                ? 'error'
                : 'uncertain',
          );
        }
        expect(calls).toBe(scenario === 'response' || scenario === 'failure' ? 1 : 0);
        expect(releaseAfterDrain).toHaveBeenCalledTimes(
          scenario === 'response' || scenario === 'cap' ? 1 : 0,
        );
        expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe(
          scenario === 'response' || scenario === 'cap' ? 'drained' : 'active',
        );
        if (receipt) {
          const dispatch = JSON.parse(receipt.toString()) as {
            bound: Record<string, unknown>;
          };
          expect(dispatch.bound).toMatchObject({
            version: 'strict-dispatch-proxy-estimate-v2',
            pricingDate: date,
            bodySha256: createHash('sha256').update(body).digest('hex'),
            requestBytes: body.length,
            proxyCostEstimateUsd: expect.any(Number),
          });
          expect(dispatch.bound).not.toHaveProperty('costUpperBoundUsd');
          expect(Number(dispatch.bound.proxyCostEstimateUsd)).toBeLessThan(1.5);
        }
        expect(
          db.prepare('SELECT phase FROM strict_v2_call_receipts ORDER BY rowid').pluck().all(),
        ).toEqual(
          scenario === 'response'
            ? ['dispatch', 'success']
            : scenario === 'failure'
              ? ['dispatch', 'failure']
              : [],
        );
        const costs = db.prepare('SELECT cost_usd FROM cost_events').pluck().all();
        expect(costs).toEqual(
          scenario === 'response' ? [1.5] : scenario === 'failure' ? [0.25] : [],
        );
      } finally {
        db.close();
      }
    },
  );
});
