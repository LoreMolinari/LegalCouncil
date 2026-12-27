import { describe, expect, it } from 'vitest';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { recordGenerationPricingEvidence } from '../../src/db/generation-pricing-evidence.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { adaptExperimentalPersistedGenerationPricing } from '../../src/db/strict-v2-experimental-pricing-adapter.js';
import {
  insertExperimentalStrictV2PricedSettlement,
  readExperimentalStrictV2PricedSettlement,
} from '../../src/db/strict-v2-priced-settlement.js';
import { readVerifiedStrictV2FinalSettlement } from '../../src/db/strict-v2-final-settlement.js';
import {
  createGenerationPricingEvidence,
  validateGenerationPricingEvidence,
} from '../../src/engine/generation-pricing-evidence.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { strictSentenza } from '../../src/engine/strict-worker-sentenza.js';
import { save } from '../../src/engine/strict-worker-state.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import {
  verifyStrictV2FinalSettlement,
  verifyStrictV2PricedFinalSettlement,
} from '../../src/engine/strict-validator-v2-settlement.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import { strictV2PricingEvidenceCommitment } from '../../src/types/strict-v2-pricing-commitment.js';
import { collectStrictV2RawHistoryWithPricing } from '../../src/db/strict-v2-history.js';
import { strictV2SettlementDurableCommitment } from '../../src/db/strict-v2-settlement-durable-commitment.js';
import type { StrictV2VerifiedGenerationPricing } from '../../src/types/strict-v2-replay-contract.js';
import { strictV2InitialFixture } from './strict-v2-accepted-fixture.js';
import { restoreStrictV2Protections } from './strict-v2-test-protections.js';

const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};
const context = (pricing: StrictV2VerifiedGenerationPricing) => ({
  ...pricing,
  dates: [],
  verifyDate: () => false,
});
const contract = {
  validateEvidence: (
    evidence: Readonly<Record<string, unknown>>,
    identity: { rootId: string; generation: number },
  ) => validateGenerationPricingEvidence(evidence, identity).ok,
  verify: (
    history: Parameters<typeof verifyStrictV2GenerationHistory>[0],
    compatibility: typeof binding,
    pricing: StrictV2VerifiedGenerationPricing,
  ) => verifyStrictV2GenerationHistory(history, compatibility, context(pricing)),
};
const validate = (
  input: Parameters<typeof verifyStrictV2PricedFinalSettlement>[0],
  compatibility: typeof binding,
  pricing: StrictV2VerifiedGenerationPricing,
) => verifyStrictV2PricedFinalSettlement(input, compatibility, context(pricing));

function fixture() {
  const { db, input } = strictV2InitialFixture();
  const created = createGenerationPricingEvidence(
    { rootId: 'root', generation: 1 },
    {
      provider: 'openai',
      model: 'gpt-6-astra',
      validFrom: '2026-11-15',
      validThrough: '2026-11-15',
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
  input.snapshot.run.root.started_at = '2026-11-15T00:00:00.000Z';
  input.snapshot.run.provider.model = policy.model;
  input.snapshot.run.provider.maxTokens = policy.maxOutputTokens;
  db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid);
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  strictV2Write(db, () =>
    recordGenerationPricingEvidence(db, {
      rootId: 'root',
      generation: 1,
      evidence: created.value,
    }),
  );
  const row = db
    .prepare("SELECT arguments_bytes FROM strict_v2_journal WHERE operation_id = 'launch'")
    .get() as { arguments_bytes: Buffer };
  const envelope = JSON.parse(row.arguments_bytes.toString()) as {
    arguments: Record<string, unknown>;
  };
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
  const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
  const writes = strictV2WorkerWrites({
    db,
    generation: 1,
    processIdentity: owner.processIdentity,
    handshakeNonceId: owner.handshakeId,
  });
  const machine = createMachineState(
    input.snapshot.run.procedure,
    input.snapshot.run.root.profile,
    [],
  );
  machine.status = 'stopped';
  writes.finishChild(
    owner,
    { lease: { rootId: 'root', epoch: 1 }, childId: 'child', expectedRevision: 1 },
    save(machine, 0),
    { status: 'stopped', sentenza: strictSentenza(machine, 'child') },
  );
  publishStrictV2Drain(db, {
    rootId: 'root',
    generation: 1,
    workerPid: process.pid,
    processIdentity: owner.processIdentity,
    handshakeNonceId: owner.handshakeId,
    transportDrained: true,
  });
  const { history, records, markers } = adaptExperimentalPersistedGenerationPricing(
    db,
    'root',
    binding,
    contract,
  );
  const receipt = {
    version: 2 as const,
    rootId: 'root',
    generation: 1,
    workerPid: process.pid,
    processIdentity: owner.processIdentity,
    handshakeNonceId: owner.handshakeId,
    rootRevision: history.root.revision,
    historySha256: strictV2Encode(history).sha256,
    pricingEvidenceSha256: strictV2PricingEvidenceCommitment(records, markers),
    durableEvidenceSha256: strictV2SettlementDurableCommitment(
      collectStrictV2RawHistoryWithPricing(db, 'root'),
    ),
    capUsd: history.root.capUsd,
    spendUsd: history.root.spendUsd,
    status: 'stopped' as const,
    children: [{ id: 'child', status: 'stopped' as const }],
    completedAt: '2026-11-15T12:00:00.000Z',
  };
  return { db, receipt };
}

function publish(data: ReturnType<typeof fixture>): void {
  strictV2Write(data.db, () => {
    insertExperimentalStrictV2PricedSettlement(data.db, data.receipt, binding, contract, validate);
    data.db
      .prepare("UPDATE runs SET status = 'stopped', completed_at = ? WHERE id IN ('root', 'child')")
      .run(data.receipt.completedAt);
  });
}

describe('experimental priced settlement receipts', () => {
  it('commits priced history and only reconciles with explicit pricing contracts', () => {
    const data = fixture();
    try {
      publish(data);
      expect(
        readExperimentalStrictV2PricedSettlement(data.db, 'root', binding, contract, validate),
      ).toEqual(data.receipt);
      expect(() =>
        readVerifiedStrictV2FinalSettlement(
          data.db,
          'root',
          { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
          verifyStrictV2FinalSettlement,
          binding.credentialScope,
        ),
      ).toThrow();
      expect(() => data.db.exec('DELETE FROM strict_v2_final_settlements')).toThrow();
    } finally {
      data.db.close();
    }
  });

  it('rejects mismatched commitments, lease identity and validation writes atomically', () => {
    const data = fixture();
    try {
      for (const receipt of [
        { ...data.receipt, pricingEvidenceSha256: '0'.repeat(64) },
        { ...data.receipt, durableEvidenceSha256: '0'.repeat(64) },
        { ...data.receipt, handshakeNonceId: 'different' },
      ]) {
        expect(() =>
          strictV2Write(data.db, () =>
            insertExperimentalStrictV2PricedSettlement(
              data.db,
              receipt,
              binding,
              contract,
              validate,
            ),
          ),
        ).toThrow();
      }
      expect(() =>
        strictV2Write(data.db, () =>
          insertExperimentalStrictV2PricedSettlement(
            data.db,
            data.receipt,
            binding,
            contract,
            (input) => {
              data.db.prepare("UPDATE runs SET heartbeat_at = 'changed' WHERE id = 'root'").run();
              return input.receipt;
            },
          ),
        ),
      ).toThrow();
      expect(
        data.db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get(),
      ).toBe(0);
    } finally {
      data.db.close();
    }
  });

  it('rolls back callback writes when the enclosing transaction catches a failure', () => {
    const data = fixture();
    try {
      const heartbeat = data.db
        .prepare("SELECT heartbeat_at FROM runs WHERE id = 'root'")
        .pluck()
        .get();
      strictV2Write(data.db, () => {
        expect(() =>
          insertExperimentalStrictV2PricedSettlement(
            data.db,
            data.receipt,
            binding,
            contract,
            (input) => {
              data.db.prepare("UPDATE runs SET heartbeat_at = 'changed' WHERE id = 'root'").run();
              return input.receipt;
            },
          ),
        ).toThrow('Invalid priced settlement validation');
      });
      expect(data.db.prepare("SELECT heartbeat_at FROM runs WHERE id = 'root'").pluck().get()).toBe(
        heartbeat,
      );
      expect(
        data.db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get(),
      ).toBe(0);
      strictV2Write(data.db, () => {
        expect(() =>
          insertExperimentalStrictV2PricedSettlement(
            data.db,
            data.receipt,
            binding,
            contract,
            () => {
              data.db.prepare("UPDATE runs SET heartbeat_at = 'changed' WHERE id = 'root'").run();
              throw new Error('validator failed');
            },
          ),
        ).toThrow('validator failed');
      });
      expect(data.db.prepare("SELECT heartbeat_at FROM runs WHERE id = 'root'").pluck().get()).toBe(
        heartbeat,
      );
    } finally {
      data.db.close();
    }
  });

  it('rolls back pricing contract writes on insertion and reconciliation', () => {
    const data = fixture();
    try {
      const heartbeat = data.db
        .prepare("SELECT heartbeat_at FROM runs WHERE id = 'root'")
        .pluck()
        .get();
      const writingContract = {
        ...contract,
        validateEvidence: (...args: Parameters<typeof contract.validateEvidence>) => {
          data.db.prepare("UPDATE runs SET heartbeat_at = 'changed' WHERE id = 'root'").run();
          return contract.validateEvidence(...args);
        },
      };
      strictV2Write(data.db, () => {
        expect(() =>
          insertExperimentalStrictV2PricedSettlement(
            data.db,
            data.receipt,
            binding,
            writingContract,
            validate,
          ),
        ).toThrow('Invalid priced settlement validation');
      });
      expect(data.db.prepare("SELECT heartbeat_at FROM runs WHERE id = 'root'").pluck().get()).toBe(
        heartbeat,
      );
      publish(data);
      expect(() =>
        readExperimentalStrictV2PricedSettlement(
          data.db,
          'root',
          binding,
          writingContract,
          validate,
        ),
      ).toThrow('Invalid priced settlement validation');
      expect(data.db.prepare("SELECT heartbeat_at FROM runs WHERE id = 'root'").pluck().get()).toBe(
        heartbeat,
      );
    } finally {
      data.db.close();
    }
  });

  it('rejects tampered evidence and terminal projections on reconciliation', () => {
    const data = fixture();
    try {
      publish(data);
      data.db.prepare("UPDATE runs SET completed_at = 'changed' WHERE id = 'child'").run();
      expect(() =>
        readExperimentalStrictV2PricedSettlement(data.db, 'root', binding, contract, validate),
      ).toThrow();
      data.db
        .prepare("UPDATE runs SET completed_at = ? WHERE id = 'child'")
        .run(data.receipt.completedAt);
      data.db.exec('DROP TRIGGER strict_v2_generation_pricing_evidence_no_update');
      data.db
        .prepare('UPDATE strict_v2_generation_pricing_evidence SET evidence_sha256 = ?')
        .run('0'.repeat(64));
      expect(() =>
        readExperimentalStrictV2PricedSettlement(data.db, 'root', binding, contract, validate),
      ).toThrow();
    } finally {
      data.db.close();
    }
  });

  it('binds original marker and operation bytes even when their semantic projection is unchanged', () => {
    const data = fixture();
    try {
      const raw = collectStrictV2RawHistoryWithPricing(data.db, 'root');
      const changed = {
        ...raw,
        history: {
          ...raw.history,
          journal: raw.history.journal.map((row) => ({ ...row })),
          operations: raw.history.operations.map((row) => ({ ...row })),
        },
      };
      const journal = changed.history.journal[0];
      const operation = changed.history.operations.find(
        (row) => row.operation_id === journal.operation_id,
      );
      const rawOperation = raw.history.operations.find(
        (row) => row.operation_id === journal.operation_id,
      );
      if (!operation || !rawOperation) throw new Error('Missing operation');
      const original = strictV2SettlementDurableCommitment(raw);
      journal.arguments_bytes = Buffer.from('changed');
      expect(strictV2SettlementDurableCommitment(changed)).not.toBe(original);
      journal.arguments_bytes = raw.history.journal[0].arguments_bytes;
      operation.arguments_bytes = Buffer.from('changed');
      expect(strictV2SettlementDurableCommitment(changed)).not.toBe(original);
      operation.arguments_bytes = rawOperation.arguments_bytes;
      operation.result_bytes = Buffer.from('changed');
      expect(strictV2SettlementDurableCommitment(changed)).not.toBe(original);
      operation.result_bytes = rawOperation.result_bytes;
      journal.created_at = 'changed';
      expect(strictV2SettlementDurableCommitment(changed)).not.toBe(original);
      journal.created_at = raw.history.journal[0].created_at;
      changed.history.operations.reverse();
      expect(strictV2SettlementDurableCommitment(changed)).toBe(original);
      changed.history.journal.reverse();
      expect(strictV2SettlementDurableCommitment(changed)).not.toBe(original);
    } finally {
      data.db.close();
    }
  });

  it('rejects externally supplied legacy dates even if a callback claims they are verified', () => {
    const data = fixture();
    try {
      const { history, records, markers } = adaptExperimentalPersistedGenerationPricing(
        data.db,
        'root',
        binding,
        contract,
      );
      expect(() =>
        verifyStrictV2PricedFinalSettlement({ history, receipt: data.receipt }, binding, {
          records,
          markers,
          dates: [{ operationId: 'dispatch', journalSha256: 'a'.repeat(64), date: '2026-11-15' }],
          verifyDate: () => true,
        }),
      ).toThrow();
    } finally {
      data.db.close();
    }
  });
});
