import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { findGenerationPricingEvidence } from '../../src/db/generation-pricing-evidence.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import {
  claimStrictV2Parent,
  StrictV2ParentClaimBusy,
} from '../../src/db/strict-v2-parent-claim.js';
import { createGenerationPricingEvidence } from '../../src/engine/generation-pricing-evidence.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { runOutputTokens } from '../../src/services/run-providers.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { deriveStrictProviderCredentialScope } from '../../src/services/strict-provider-credential-scope.js';
import { prepareFirstPricedPrespawnPreview } from '../../src/services/strict-v2-first-priced-prespawn.js';
import { bridgeExperimentalPricedStrictV2PrespawnConfigured } from '../../src/services/strict-v2-prespawn-priced-bridge.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from '../db/strict-v2-accepted-fixture.js';

const gatePreload = fileURLToPath(
  new URL('./strict-v2-priced-bridge-handoff-gate.cjs', import.meta.url),
);
const key = 'priced-bridge-integration-key';

async function waitFor(predicate: () => boolean, done: Promise<unknown>): Promise<void> {
  const deadline = Date.now() + 10000;
  let finished = false;
  void done.then(
    () => (finished = true),
    () => (finished = true),
  );
  while (!predicate()) {
    if (finished) throw new Error('Child finished before reaching the expected boundary');
    if (Date.now() >= deadline) throw new Error('Timed out waiting for the child boundary');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('experimental priced admission bridge with a real child', () => {
  it('holds the parent claim through handoff and settles the resumed HTTP worker', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-priced-bridge-handoff-'));
    const path = join(directory, 'history.sqlite');
    const gateReady = join(directory, 'bound-ready');
    const gateRelease = join(directory, 'bound-release');
    const registry = new LaunchRegistry();
    let requests = 0;
    let releaseResponse: (() => void) | undefined;
    const server = http.createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        requests += 1;
        const respond = () => {
          if (response.headersSent || response.destroyed) return;
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              model: 'gpt-6-astra',
              choices: [
                { finish_reason: 'stop', message: { role: 'assistant', content: 'answer' } },
              ],
              usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
            }),
          );
        };
        if (requests === 1) releaseResponse = respond;
        else respond();
      });
    });
    let db: Database.Database | undefined;
    let observer: Database.Database | undefined;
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
      vi.stubEnv('LITELLM_API_KEY', key);
      vi.stubEnv('LC_CONFIG_DEFAULT_PROVIDER', undefined);
      vi.stubEnv('LC_CONFIG_DEFAULT_MODEL', undefined);
      vi.stubEnv('LC_CONFIG_LITELLM_BASE_URL', undefined);
      vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', undefined);
      vi.stubEnv('LC_PRICED_BRIDGE_GATE_READY', gateReady);
      vi.stubEnv('LC_PRICED_BRIDGE_GATE_RELEASE', gateRelease);
      vi.stubEnv('NODE_OPTIONS', `--require=${JSON.stringify(gatePreload)}`);

      const initial = strictV2InitialFixture(path);
      db = initial.db;
      const { input } = initial;
      const evidence = createGenerationPricingEvidence(
        { rootId: 'root', generation: 2 },
        {
          provider: 'litellm',
          model: 'gpt-6-astra',
          validFrom: date,
          validThrough: date,
          maxInputTokens: 300_000,
          maxOutputTokens: runOutputTokens('gpt-6-astra'),
          cacheMode: 'included-in-input-no-storage',
        },
      );
      if (!evidence.ok || evidence.value.kind !== 'proxy-estimate')
        throw new Error('Missing proxy pricing');
      const policy = evidence.value.policy;
      const pricing = {
        version: 'token-v1' as const,
        inputUsdPerMillion: evidence.value.rates.inputUsdPerMillion,
        outputUsdPerMillion: evidence.value.rates.outputUsdPerMillion,
        policy: JSON.parse(strictV2Encode(policy).json),
      };
      input.snapshot.pricing = pricing;
      input.snapshot.run.pricing = pricing;
      input.snapshot.run.root.started_at = `${date}T00:00:00.000Z`;
      input.snapshot.run.children[0].started_at = `${date}T00:00:00.000Z`;
      input.snapshot.run.root.cost_cap_usd = 20;
      input.snapshot.run.children[0].cost_cap_usd = 20;
      Object.assign(input.snapshot.run.provider, {
        provider: 'litellm',
        baseUrl,
        model: policy.model,
        maxTokens: policy.maxOutputTokens,
        maxTokensField: 'max_tokens',
        timeoutMs: 600000,
        credentialScope: scope,
      });
      const procedure = structuredClone(findProcedure('civil_ordinary'));
      input.snapshot.run.procedure = procedure;
      for (const run of [input.snapshot.run.root, ...input.snapshot.run.children]) {
        run.procedure_id = procedure.id;
        run.procedure_version = procedure.version;
      }
      const machine = createMachineState(procedure, input.snapshot.run.root.profile, []);
      machine.status = 'running';
      input.checkpoints[0].machine = save(machine, 0);
      db.prepare(
        "UPDATE runs SET cost_cap_usd = 20, procedure_id = ?, procedure_version = ? WHERE id IN ('root', 'child')",
      ).run(procedure.id, String(procedure.version));
      publishAcceptedActorHistory(db, input, {
        version: 'strict-dispatch-proxy-estimate-v1',
        bodySha256: 'a'.repeat(64),
        requestBytes: 100,
        proxyCostEstimateUsd: 19,
      });
      setAppState(db, 'config.global_budget_usd', '50');
      setAppState(db, 'config.default_provider', 'litellm');
      setAppState(db, 'config.default_model', policy.model);
      setAppState(db, 'config.litellm_base_url', baseUrl);
      observer = new Database(path, { readonly: true, fileMustExist: true });

      const preview = await prepareFirstPricedPrespawnPreview(db, 'root');
      expect(preview.preview.cleanBoundary).toBe(true);
      if (!preview.pricing?.ok) throw new Error('Missing priced preview');
      const approval = {
        version: 2 as const,
        rootId: 'root',
        requestId: 'priced-bridge-handoff',
        previewToken: preview.pricing.previewToken,
        approvedCapUsd: 20,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      const result = bridgeExperimentalPricedStrictV2PrespawnConfigured(
        db,
        registry,
        approval,
        scope,
        { tokensPerByte: 1, framingTokens: 100 },
      );
      expect(result).toMatchObject({
        replayed: false,
        receipt: { approval, decision: 'accepted', generation: 2 },
      });
      const done = registry.get('root')?.done;
      if (!done) throw new Error('Missing supervised launch');
      expect(() => claimStrictV2Parent(observer!, 'root')).toThrow(StrictV2ParentClaimBusy);
      expect(sumRunningCaps(observer)).toBe(20);
      expect(findGenerationPricingEvidence(observer, 'root', 2)?.evidence).toEqual(evidence.value);
      expect(
        observer
          .prepare('SELECT root_id, generation, request_id FROM strict_v2_parent_provenance')
          .get(),
      ).toEqual({ root_id: 'root', generation: 2, request_id: approval.requestId });

      await waitFor(() => existsSync(gateReady), done);
      const childPid = Number(readFileSync(gateReady, 'utf8'));
      expect(childPid).toBeGreaterThan(0);
      expect(childPid).not.toBe(process.pid);
      expect(() => claimStrictV2Parent(observer!, 'root')).toThrow(StrictV2ParentClaimBusy);
      expect(requests).toBe(0);
      expect(
        observer
          .prepare(
            'SELECT worker_pid FROM strict_v2_spawn_capability_bindings WHERE generation = 2',
          )
          .pluck()
          .get(),
      ).toBe(childPid);
      expect(
        bridgeExperimentalPricedStrictV2PrespawnConfigured(db, registry, approval, scope, {
          tokensPerByte: 1,
          framingTokens: 100,
        }),
      ).toEqual({ replayed: true, receipt: result.receipt });

      writeFileSync(gateRelease, 'release');
      await waitFor(() => releaseResponse !== undefined, done);
      await waitFor(() => {
        try {
          const claim = claimStrictV2Parent(observer!, 'root');
          claim.release();
          return true;
        } catch (error) {
          if (error instanceof StrictV2ParentClaimBusy) return false;
          throw error;
        }
      }, done);
      expect(sumRunningCaps(observer)).toBe(20);
      expect(
        observer.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get(),
      ).toBe(0);
      expect(
        observer
          .prepare('SELECT state, worker_pid FROM strict_v2_attempts WHERE generation = 2')
          .get(),
      ).toEqual({ state: 'active', worker_pid: childPid });

      releaseResponse!();
      await done;
      expect(registry.has('root')).toBe(false);
      expect(requests).toBeGreaterThan(0);
      expect(
        observer
          .prepare('SELECT phase FROM strict_v2_call_receipts WHERE generation = 2 ORDER BY rowid')
          .pluck()
          .all(),
      ).toEqual(Array.from({ length: requests }, () => ['dispatch', 'success']).flat());
      expect(
        observer
          .prepare('SELECT state, worker_pid FROM strict_v2_attempts WHERE generation = 2')
          .get(),
      ).toEqual({ state: 'drained', worker_pid: childPid });
      const settlementBytes = observer
        .prepare(
          "SELECT receipt_bytes FROM strict_v2_final_settlements WHERE root_id = 'root' AND generation = 2",
        )
        .pluck()
        .get() as Buffer;
      expect(settlementBytes).toBeDefined();
      expect(JSON.parse(settlementBytes.toString())).toMatchObject({
        version: 2,
        rootId: 'root',
        generation: 2,
        workerPid: childPid,
        status: 'completed',
        capUsd: 20,
        children: [{ id: 'child', status: 'completed' }],
      });
      expect(
        observer
          .prepare("SELECT status FROM runs WHERE id IN ('root', 'child') ORDER BY id")
          .pluck()
          .all(),
      ).toEqual(['completed', 'completed']);
      expect(sumRunningCaps(observer)).toBe(0);
      expect(observer.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(observer.pragma('foreign_key_check')).toEqual([]);
    } finally {
      writeFileSync(gateRelease, 'release');
      releaseResponse?.();
      await registry.stopAll();
      observer?.close();
      db?.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);
});
