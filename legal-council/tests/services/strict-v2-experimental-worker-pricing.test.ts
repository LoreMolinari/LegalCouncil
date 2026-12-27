import { describe, expect, it, vi } from 'vitest';
import { recordGenerationPricingEvidence } from '../../src/db/generation-pricing-evidence.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { collectStrictV2RawHistoryWithPricing } from '../../src/db/strict-v2-history.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { createGenerationPricingEvidence } from '../../src/engine/generation-pricing-evidence.js';
import { advanceTurn, createMachineState } from '../../src/engine/state-machine.js';
import { estimateHistoricalStrictV2Pricing } from '../../src/engine/strict-v2-pricing.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import {
  createExperimentalGenerationPricedWorkerReadStore,
  createExperimentalGenerationPricedWorkerStore,
  verifyExperimentalGenerationPricedInFlight,
} from '../../src/services/strict-v2-experimental-worker-pricing.js';
import { createStrictV2WorkerReadStore } from '../../src/services/strict-v2-experimental.js';
import { strictV2Decode, strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';
import { restoreStrictV2Protections } from '../db/strict-v2-test-protections.js';

const date = '2026-11-15';
const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};
const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
const write = (expectedRevision: number) => ({
  lease: { rootId: 'root', epoch: 1 },
  childId: 'child',
  expectedRevision,
});

function fixture() {
  const { db, input } = strictV2InitialFixture();
  const created = createGenerationPricingEvidence(
    { rootId: 'root', generation: 1 },
    {
      provider: 'openai',
      model: 'gpt-6-astra',
      validFrom: date,
      validThrough: date,
      maxInputTokens: 300_000,
      maxOutputTokens: 10_000,
      cacheMode: 'included-in-input-no-storage',
    },
  );
  if (!created.ok || created.value.kind !== 'catalog-bound') throw new Error('Missing pricing');
  const policy = created.value.policy;
  const pricing = {
    version: 'token-v1' as const,
    inputUsdPerMillion: policy.inputUsdPerMillion,
    outputUsdPerMillion: policy.outputUsdPerMillion,
    policy: JSON.parse(strictV2Encode(policy).json),
  };
  input.snapshot.pricing = pricing;
  input.snapshot.run.pricing = pricing;
  input.snapshot.run.root.started_at = `${date}T00:00:00.000Z`;
  input.snapshot.run.root.cost_cap_usd = 20;
  input.snapshot.run.children[0].cost_cap_usd = 20;
  input.snapshot.run.provider.model = policy.model;
  input.snapshot.run.provider.maxTokens = policy.maxOutputTokens;
  db.prepare("UPDATE runs SET cost_cap_usd = 20 WHERE id IN ('root', 'child')").run();
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  strictV2Write(db, () =>
    recordGenerationPricingEvidence(db, { rootId: 'root', generation: 1, evidence: created.value }),
  );
  const row = db
    .prepare(
      "SELECT arguments_bytes, arguments_sha256 FROM strict_v2_journal WHERE operation_id = 'launch'",
    )
    .get() as { arguments_bytes: Buffer; arguments_sha256: string };
  const envelope = strictV2Decode({
    json: row.arguments_bytes.toString('utf8'),
    sha256: row.arguments_sha256,
  }) as { arguments: Record<string, unknown> };
  envelope.arguments.generationPricingSha256 = strictV2Encode(created.value).sha256;
  const marked = strictV2Encode(envelope);
  db.exec(
    'DROP TRIGGER strict_v2_journal_no_update; DROP TRIGGER strict_v2_operation_receipts_no_update',
  );
  db.prepare(
    "UPDATE strict_v2_journal SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = 'launch'",
  ).run(Buffer.from(marked.json), marked.sha256);
  db.prepare(
    "UPDATE strict_v2_operation_receipts SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = 'launch'",
  ).run(Buffer.from(marked.json), marked.sha256);
  restoreStrictV2Protections(db, [
    'strict_v2_journal_no_update',
    'strict_v2_operation_receipts_no_update',
  ]);
  const maximum = estimateHistoricalStrictV2Pricing(policy, {
    inputTokens: policy.maxInputTokens,
    outputTokens: policy.maxOutputTokens,
    date,
  });
  const observed = estimateHistoricalStrictV2Pricing(policy, {
    inputTokens: 2,
    outputTokens: 1,
    date,
  });
  if (!maximum.ok || !observed.ok) throw new Error('Missing estimate');
  return { db, input, maximum: maximum.value.costUsd, observed: observed.value.costUsd };
}

function worker(data: ReturnType<typeof fixture>, scope = binding.credentialScope) {
  return createExperimentalGenerationPricedWorkerStore(
    {
      db: data.db,
      generation: 1,
      processIdentity: owner.processIdentity,
      handshakeNonceId: owner.handshakeId,
    },
    { ...binding, credentialScope: scope },
    owner,
  );
}

function dispatch(data: ReturnType<typeof fixture>, version: 'v1' | 'v2' = 'v2') {
  const { store, writes } = worker(data);
  const machine = createMachineState(
    data.input.snapshot.run.procedure,
    data.input.snapshot.run.root.profile,
    [],
  );
  machine.status = 'running';
  const turn = advanceTurn(machine);
  if (!turn) throw new Error('Missing turn');
  store.openTurn(
    write(1),
    save(machine, 1),
    openStrictTurn(turn, () => 1),
  );
  const bound =
    version === 'v2'
      ? {
          version: 'strict-dispatch-bound-v2' as const,
          bodySha256: 'a'.repeat(64),
          requestBytes: 100,
          costUpperBoundUsd: data.maximum,
          pricingDate: date,
        }
      : {
          version: 'strict-dispatch-bound-v1' as const,
          bodySha256: 'a'.repeat(64),
          requestBytes: 100,
          costUpperBoundUsd: data.maximum,
        };
  return {
    store,
    dispatch: () => writes.dispatchActor(owner, write(2), 0, 'call', bound),
  };
}

describe('experimental generation-priced worker service', () => {
  it('opts into verified pricing for active reads without changing the default reader', () => {
    const data = fixture();
    try {
      const before = collectStrictV2RawHistoryWithPricing(data.db, 'root');
      expect(() => createStrictV2WorkerReadStore(data.db, binding).load('root')).toThrow();
      const reader = createExperimentalGenerationPricedWorkerReadStore(data.db, binding);
      expect(reader.load('root')).toMatchObject({ recordedSpendUsd: 0 });
      expect(reader.readTranscript('child')).toEqual([]);
      expect(reader.readCostEvents('child')).toEqual([]);
      expect(() =>
        createExperimentalGenerationPricedWorkerReadStore(data.db, {
          ...binding,
          credentialScope: 'wrong',
        }).load('root'),
      ).toThrow();
      expect(collectStrictV2RawHistoryWithPricing(data.db, 'root')).toEqual(before);
    } finally {
      data.db.close();
    }
  });

  it('verifies a dated in-flight dispatch and commits its priced success', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${date}T12:00:00.000Z`));
    const data = fixture();
    try {
      const prepared = dispatch(data);
      expect(prepared.dispatch().kind).toBe('created');
      expect(() => prepared.store.load('root')).toThrow();
      data.db.transaction(() => {
        expect(() =>
          verifyExperimentalGenerationPricedInFlight(data.db, 'root', binding, 'call'),
        ).not.toThrow();
        expect(() =>
          verifyExperimentalGenerationPricedInFlight(data.db, 'root', binding, 'wrong'),
        ).toThrow();
      })();
      expect(() =>
        verifyExperimentalGenerationPricedInFlight(data.db, 'root', binding, 'call'),
      ).toThrow();
      prepared.store.actorSucceeded(
        write(3),
        0,
        'call',
        { content: 'answer', actType: 'written', isAiGenerated: true },
        {
          id: 'call',
          runId: 'child',
          provider: 'openai',
          model: 'gpt-6-astra',
          inputTokens: 2,
          outputTokens: 1,
          costUsd: data.observed,
        },
        true,
      );
      expect(prepared.store.load('root')?.recordedSpendUsd).toBe(data.observed);
      expect(prepared.store.readTranscript('child')).toMatchObject([{ content: 'answer' }]);
    } finally {
      data.db.close();
      vi.useRealTimers();
    }
  });

  it('rejects undated generation-priced dispatch and rolls back its write', () => {
    const data = fixture();
    try {
      const prepared = dispatch(data, 'v1');
      const before = collectStrictV2RawHistoryWithPricing(data.db, 'root');
      expect(() => prepared.dispatch()).toThrow();
      expect(collectStrictV2RawHistoryWithPricing(data.db, 'root')).toEqual(before);
    } finally {
      data.db.close();
    }
  });

  it('rejects corrupted pricing evidence before in-flight settlement', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${date}T12:00:00.000Z`));
    const data = fixture();
    try {
      const prepared = dispatch(data);
      expect(prepared.dispatch().kind).toBe('created');
      const trigger = data.db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'strict_v2_generation_pricing_evidence_no_update'",
        )
        .get() as { sql: string };
      data.db.exec(
        "DROP TRIGGER strict_v2_generation_pricing_evidence_no_update; UPDATE strict_v2_generation_pricing_evidence SET evidence_sha256 = '0000000000000000000000000000000000000000000000000000000000000000'",
      );
      data.db.exec(trigger.sql);
      const before = collectStrictV2RawHistoryWithPricing(data.db, 'root');
      expect(() => prepared.store.load('root')).toThrow();
      expect(() => prepared.store.actorFailed(write(3), 0, 'call', 'failed', null)).toThrow();
      expect(collectStrictV2RawHistoryWithPricing(data.db, 'root')).toEqual(before);
    } finally {
      data.db.close();
      vi.useRealTimers();
    }
  });
});
