import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import {
  claimStrictV2Parent,
  StrictV2ParentClaimBusy,
} from '../../src/db/strict-v2-parent-claim.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { appendStrictV2SettlementInterruption } from '../../src/db/strict-v2-settlement-interruption.js';
import { freezeStrictV2Pricing } from '../../src/engine/strict-v2-pricing.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { runOutputTokens } from '../../src/services/run-providers.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { deriveStrictProviderCredentialScope } from '../../src/services/strict-provider-credential-scope.js';
import { prepareFirstPricedPrespawnPreview } from '../../src/services/strict-v2-first-priced-prespawn.js';
import { bridgeExperimentalPricedStrictV2PrespawnConfigured } from '../../src/services/strict-v2-prespawn-priced-bridge.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const mocked = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('../../src/services/strict-v2-prespawn-priced-supervisor.js', () => ({
  superviseExperimentalPricedStrictV2PrespawnConfigured: mocked.start,
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('priced bridge database admission', () => {
  it('persists priced acceptance and parent provenance, then fences recovery until readiness', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-15T12:00:00.000Z'));
    vi.stubEnv('OPENAI_API_KEY', 'priced-bridge-test-key');
    vi.stubEnv('LC_CONFIG_DEFAULT_PROVIDER', undefined);
    vi.stubEnv('LC_CONFIG_DEFAULT_MODEL', undefined);
    vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', undefined);
    const directory = mkdtempSync(join(tmpdir(), 'strict-priced-bridge-'));
    const { db, input } = strictV2InitialFixture(join(directory, 'history.sqlite'));
    let ready!: () => void;
    let finish!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const donePromise = new Promise<void>((resolve) => {
      finish = resolve;
    });
    mocked.start.mockReturnValue({ ready: readyPromise, done: donePromise, stop: vi.fn() });
    try {
      const date = '2026-11-15';
      const model = 'gpt-6-astra';
      const baseUrl = 'https://api.openai.com/v1';
      const scope = deriveStrictProviderCredentialScope({
        provider: 'openai',
        baseUrl,
        apiKey: 'priced-bridge-test-key',
      });
      const policy = freezeStrictV2Pricing({
        provider: 'openai',
        model,
        validFrom: date,
        validThrough: date,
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
      const procedure = structuredClone(findProcedure('civil_ordinary'));
      input.snapshot.pricing = pricing;
      input.snapshot.run.pricing = pricing;
      input.snapshot.run.root.started_at = `${date}T00:00:00.000Z`;
      input.snapshot.run.children[0].started_at = `${date}T00:00:00.000Z`;
      for (const run of [input.snapshot.run.root, input.snapshot.run.children[0]]) {
        run.procedure_id = procedure.id;
        run.procedure_version = procedure.version;
      }
      input.snapshot.run.procedure = procedure;
      Object.assign(input.snapshot.run.provider, {
        baseUrl,
        model,
        maxTokens: runOutputTokens(model),
        maxTokensField: 'max_completion_tokens',
        timeoutMs: 600000,
        credentialScope: scope,
      });
      const machine = createMachineState(procedure, input.snapshot.run.root.profile, []);
      machine.status = 'running';
      input.checkpoints[0].machine = save(machine, 0);
      db.prepare(
        "UPDATE runs SET procedure_id = ?, procedure_version = ? WHERE id IN ('root', 'child')",
      ).run(procedure.id, String(procedure.version));
      setAppState(db, 'config.default_provider', 'openai');
      setAppState(db, 'config.default_model', model);
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const owner = {
        rootId: 'root',
        generation: 1,
        workerPid: process.pid,
        processIdentity: 'test-process',
        handshakeNonceId: 'nonce',
      };
      publishStrictV2Drain(db, { ...owner, transportDrained: true });
      strictV2Write(db, () => {
        appendStrictV2SettlementInterruption(db, owner, new Date().toISOString());
        db.prepare("UPDATE runs SET status = 'errored' WHERE id = 'root'").run();
      });
      const preview = await prepareFirstPricedPrespawnPreview(db, 'root');
      if (!preview.pricing) throw new Error('Missing priced preview');
      const approval = {
        version: 2 as const,
        rootId: 'root',
        requestId: 'priced-bridge',
        previewToken: preview.pricing.previewToken,
        approvedCapUsd: 2,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      const registry = new LaunchRegistry();
      const bound = { tokensPerByte: 1, framingTokens: 100 };
      expect(
        bridgeExperimentalPricedStrictV2PrespawnConfigured(db, registry, approval, scope, bound),
      ).toMatchObject({ replayed: false, receipt: { decision: 'accepted', generation: 2 } });
      expect(sumRunningCaps(db)).toBe(2);
      expect(
        db.prepare('SELECT root_id, generation, request_id FROM strict_v2_parent_provenance').get(),
      ).toEqual({ root_id: 'root', generation: 2, request_id: 'priced-bridge' });
      expect(
        db.prepare('SELECT count(*) FROM strict_v2_generation_pricing_evidence').pluck().get(),
      ).toBe(1);
      expect(() => claimStrictV2Parent(db, 'root')).toThrow(StrictV2ParentClaimBusy);
      expect(
        bridgeExperimentalPricedStrictV2PrespawnConfigured(db, registry, approval, scope, bound),
      ).toMatchObject({ replayed: true, receipt: { decision: 'accepted', generation: 2 } });
      await Promise.resolve();
      expect(mocked.start).toHaveBeenCalledOnce();
      ready();
      await readyPromise;
      await Promise.resolve();
      const nextClaim = claimStrictV2Parent(db, 'root');
      nextClaim.release();
      finish();
      await donePromise;
      await Promise.resolve();
      expect(registry.has('root')).toBe(false);
    } finally {
      finish();
      await donePromise;
      await Promise.resolve();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
