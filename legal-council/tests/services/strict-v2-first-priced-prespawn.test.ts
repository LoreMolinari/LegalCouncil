import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { appendStrictV2SettlementInterruption } from '../../src/db/strict-v2-settlement-interruption.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { freezeStrictV2Pricing } from '../../src/engine/strict-v2-pricing.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { computeResumePreview } from '../../src/services/resume-service.js';
import { runOutputTokens } from '../../src/services/run-providers.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { deriveStrictProviderCredentialScope } from '../../src/services/strict-provider-credential-scope.js';
import {
  admitFirstPricedPrespawn,
  prepareFirstPricedPrespawnPreview,
} from '../../src/services/strict-v2-first-priced-prespawn.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const date = '2026-11-15';
const model = 'gpt-6-astra';
const key = 'first-priced-test-key';
const baseUrl = 'https://api.openai.com/v1';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function fixture() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(`${date}T12:00:00.000Z`));
  vi.stubEnv('OPENAI_API_KEY', key);
  vi.stubEnv('LC_CONFIG_DEFAULT_PROVIDER', undefined);
  vi.stubEnv('LC_CONFIG_DEFAULT_MODEL', undefined);
  vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', undefined);
  const { db, input } = strictV2InitialFixture();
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
    credentialScope: deriveStrictProviderCredentialScope({
      provider: 'openai',
      baseUrl,
      apiKey: key,
    }),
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
  publishStrictV2Drain(db, {
    rootId: 'root',
    generation: 1,
    workerPid: process.pid,
    processIdentity: 'test-process',
    handshakeNonceId: 'nonce',
    transportDrained: true,
  });
  strictV2Write(db, () => {
    appendStrictV2SettlementInterruption(
      db,
      {
        rootId: 'root',
        generation: 1,
        workerPid: process.pid,
        processIdentity: 'test-process',
        handshakeNonceId: 'nonce',
      },
      new Date().toISOString(),
    );
    db.prepare("UPDATE runs SET status = 'errored' WHERE id = 'root'").run();
  });
  return db;
}

function approval(token: string) {
  return {
    version: 2 as const,
    rootId: 'root',
    requestId: 'first-priced-request',
    previewToken: token,
    approvedCapUsd: 2,
    confirmCost: true as const,
    acknowledgeUncertainCharges: true as const,
  };
}

describe('first priced pre-spawn service', () => {
  it('blocks an otherwise matching proposal without creating a reservation or capability', async () => {
    const db = fixture();
    try {
      const before = sumRunningCaps(db);
      const preview = await prepareFirstPricedPrespawnPreview(db, 'root');
      expect(preview.preview).toMatchObject({ cleanBoundary: true, admissionAllowed: false });
      expect(preview.pricing?.ok).toBe(true);
      if (!preview.pricing) throw new Error('Missing proposal');
      const result = await admitFirstPricedPrespawn(db, approval(preview.pricing.previewToken));
      expect(result).toEqual({ status: 'blocked', reason: 'priced_recovery_unavailable' });
      expect(sumRunningCaps(db)).toBe(before);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
      expect(db.prepare('SELECT count(*) FROM strict_v2_spawn_capabilities').pluck().get()).toBe(0);
      expect(
        db.prepare('SELECT count(*) FROM strict_v2_generation_pricing_evidence').pluck().get(),
      ).toBe(0);
      expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(0);
      expect(computeResumePreview(db, 'root')).toMatchObject({
        eligible: false,
        previewToken: null,
      });
    } finally {
      db.close();
    }
  });

  it('refuses a changed UTC day and preserves the existing cap', async () => {
    const db = fixture();
    try {
      const preview = await prepareFirstPricedPrespawnPreview(db, 'root');
      if (!preview.pricing) throw new Error('Missing proposal');
      vi.setSystemTime(new Date('2026-11-16T00:00:00.000Z'));
      const result = await admitFirstPricedPrespawn(db, approval(preview.pricing.previewToken));
      expect(result).toMatchObject({
        status: 'recorded',
        result: { replayed: false, receipt: { decision: 'rejected', code: 'stale_preview' } },
      });
      expect(sumRunningCaps(db)).toBe(0);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
    } finally {
      db.close();
    }
  });

  it('rechecks credentials under the strict transaction and rejects rotation', async () => {
    const db = fixture();
    try {
      const preview = await prepareFirstPricedPrespawnPreview(db, 'root');
      if (!preview.pricing) throw new Error('Missing proposal');
      vi.stubEnv('OPENAI_API_KEY', 'another-key');
      await expect(
        admitFirstPricedPrespawn(db, approval(preview.pricing.previewToken)),
      ).rejects.toThrow();
      expect(sumRunningCaps(db)).toBe(0);
      expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  });

  it('refuses a stale budget preview and replays the refusal without reserving', async () => {
    const db = fixture();
    try {
      const preview = await prepareFirstPricedPrespawnPreview(db, 'root');
      if (!preview.pricing) throw new Error('Missing proposal');
      const terms = approval(preview.pricing.previewToken);
      setAppState(db, 'config.global_budget_usd', '40');
      const result = await admitFirstPricedPrespawn(db, terms);
      expect(result).toMatchObject({
        status: 'recorded',
        result: { replayed: false, receipt: { decision: 'rejected', code: 'stale_preview' } },
      });
      const replay = await admitFirstPricedPrespawn(db, terms);
      expect(replay).toMatchObject({
        status: 'recorded',
        result: { replayed: true, receipt: { decision: 'rejected', code: 'stale_preview' } },
      });
      expect(sumRunningCaps(db)).toBe(0);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
    } finally {
      db.close();
    }
  });

  it('rejects a changed configured model without recording a decision', async () => {
    const db = fixture();
    try {
      const preview = await prepareFirstPricedPrespawnPreview(db, 'root');
      if (!preview.pricing) throw new Error('Missing proposal');
      setAppState(db, 'config.default_model', 'different-model');
      await expect(
        admitFirstPricedPrespawn(db, approval(preview.pricing.previewToken)),
      ).rejects.toThrow();
      expect(sumRunningCaps(db)).toBe(0);
      expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  });
});
