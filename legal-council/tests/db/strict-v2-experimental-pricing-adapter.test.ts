import { describe, expect, it } from 'vitest';
import {
  createGenerationPricingEvidence,
  validateGenerationPricingEvidence,
} from '../../src/engine/generation-pricing-evidence.js';
import { adaptExperimentalPersistedGenerationPricing } from '../../src/services/strict-v2-experimental-pricing.js';
import { adaptExperimentalPersistedGenerationPricing as adaptWithContract } from '../../src/db/strict-v2-experimental-pricing-adapter.js';
import { adaptStrictV2GenerationRawHistory } from '../../src/db/strict-v2-adapter-generations.js';
import { recordGenerationPricingEvidence } from '../../src/db/generation-pricing-evidence.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import {
  appendStrictV2Event,
  createStrictV2InitialHistory,
} from '../../src/db/strict-v2-journal.js';
import { strictV2SettlementReplay } from '../../src/db/strict-v2-settlement-replay.js';
import { collectStrictV2RawHistoryWithPricing } from '../../src/db/strict-v2-history.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { strictV2Decode, strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type { StrictV2PersistedGenerationPricingContract } from '../../src/types/strict-v2-replay-contract.js';
import { strictV2InitialFixture } from './strict-v2-accepted-fixture.js';

const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

function fixture() {
  const { db, input } = strictV2InitialFixture();
  const result = createGenerationPricingEvidence(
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
  if (!result.ok || result.value.kind !== 'catalog-bound') throw new Error('Missing pricing');
  const policy = result.value.policy;
  const pricing = {
    version: 'token-v1' as const,
    inputUsdPerMillion: policy.inputUsdPerMillion,
    outputUsdPerMillion: policy.outputUsdPerMillion,
    policy: JSON.parse(strictV2Encode(policy).json),
  };
  input.snapshot.pricing = pricing;
  input.snapshot.run.pricing = pricing;
  input.snapshot.run.root.started_at = '2026-11-15T00:00:00Z';
  input.snapshot.run.provider.model = policy.model;
  input.snapshot.run.provider.maxTokens = policy.maxOutputTokens;
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  return { db, evidence: result.value };
}

function mark(
  db: ReturnType<typeof strictV2InitialFixture>['db'],
  digest: string,
  receipt = true,
): void {
  const row = db
    .prepare(
      'SELECT arguments_bytes, arguments_sha256 FROM strict_v2_journal WHERE root_revision = 1',
    )
    .get() as { arguments_bytes: Buffer; arguments_sha256: string };
  const envelope = strictV2Decode({
    json: row.arguments_bytes.toString('utf8'),
    sha256: row.arguments_sha256,
  }) as { arguments: Record<string, unknown> };
  envelope.arguments.generationPricingSha256 = digest;
  const encoded = strictV2Encode(envelope);
  db.exec('DROP TRIGGER strict_v2_journal_no_update');
  db.prepare('UPDATE strict_v2_journal SET arguments_bytes = ?, arguments_sha256 = ?').run(
    Buffer.from(encoded.json),
    encoded.sha256,
  );
  if (receipt) {
    db.exec('DROP TRIGGER strict_v2_operation_receipts_no_update');
    db.prepare(
      'UPDATE strict_v2_operation_receipts SET arguments_bytes = ?, arguments_sha256 = ?',
    ).run(Buffer.from(encoded.json), encoded.sha256);
  }
}

describe('experimental persisted generation pricing adapter', () => {
  it('requires explicit pricing replay for a drained settlement boundary', () => {
    const { db, evidence } = fixture();
    try {
      strictV2Write(db, () =>
        recordGenerationPricingEvidence(db, { rootId: 'root', generation: 1, evidence }),
      );
      mark(db, strictV2Encode(evidence).sha256);
      strictV2Write(db, () => {
        appendStrictV2Event(
          db,
          {
            rootId: 'root',
            generation: 1,
            workerPid: process.pid,
            processIdentity: 'test-process',
            handshakeNonceId: 'nonce',
            operationId: 'drain',
            kind: 'drain',
            arguments: { state: 'drained' },
            createdAt: 'later',
          },
          null,
        );
        db.exec(
          "UPDATE strict_v2_attempts SET state = 'draining'; UPDATE strict_v2_attempts SET state = 'drained', ended_at = 'later'",
        );
      });
      const generations = {
        replay: replayStrictV2Generations,
        verify: verifyStrictV2GenerationHistory,
      };
      const contract: StrictV2PersistedGenerationPricingContract = {
        validateEvidence: (value, identity) =>
          validateGenerationPricingEvidence(value, identity).ok,
        verify: (history, compatibility, pricing) =>
          verifyStrictV2GenerationHistory(history, compatibility, {
            ...pricing,
            dates: [],
            verifyDate: () => false,
          }),
      };
      const before = collectStrictV2RawHistoryWithPricing(db, 'root');
      expect(() => strictV2SettlementReplay(db, 'root', generations, binding, 'direct')).toThrow();
      expect(
        strictV2SettlementReplay(db, 'root', generations, binding, 'direct', contract).children,
      ).toEqual([{ id: 'child', status: null }]);
      expect(collectStrictV2RawHistoryWithPricing(db, 'root')).toEqual(before);
    } finally {
      db.close();
    }
  });

  it('fails closed when the injected verifier is unavailable', () => {
    const { db } = fixture();
    try {
      expect(() =>
        adaptWithContract(db, 'root', binding, {
          validateEvidence: () => true,
          verify: () => {
            throw new Error('Verifier unavailable');
          },
        }),
      ).toThrow('Verifier unavailable');
    } finally {
      db.close();
    }
  });

  it('preserves the legacy history hash when no pricing evidence exists', () => {
    const { db } = fixture();
    try {
      const raw = collectStrictV2RawHistoryWithPricing(db, 'root');
      const legacy = adaptStrictV2GenerationRawHistory(raw.history, 'root', binding, {
        replay: replayStrictV2Generations,
        verify: verifyStrictV2GenerationHistory,
      });
      const adapted = adaptExperimentalPersistedGenerationPricing(db, 'root', binding);
      expect(adapted.admissionAllowed).toBe(false);
      expect(adapted.records).toEqual([]);
      expect(strictV2Encode(adapted.history).sha256).toBe(strictV2Encode(legacy.history).sha256);
    } finally {
      db.close();
    }
  });

  it('replays marked persisted evidence without changing stored journal bytes', () => {
    const { db, evidence } = fixture();
    try {
      strictV2Write(db, () =>
        recordGenerationPricingEvidence(db, { rootId: 'root', generation: 1, evidence }),
      );
      mark(db, strictV2Encode(evidence).sha256);
      const before = collectStrictV2RawHistoryWithPricing(db, 'root');
      const adapted = adaptExperimentalPersistedGenerationPricing(db, 'root', binding);
      expect(adapted.admissionAllowed).toBe(false);
      expect(adapted.records).toEqual([
        { rootId: 'root', generation: 1, evidence: strictV2Encode(evidence) },
      ]);
      expect(collectStrictV2RawHistoryWithPricing(db, 'root')).toEqual(before);
    } finally {
      db.close();
    }
  });

  it.each(['unmarked', 'missing', 'mismatched', 'receipt'])(
    'rejects %s persisted evidence',
    (kind) => {
      const { db, evidence } = fixture();
      try {
        if (kind !== 'missing') {
          strictV2Write(db, () =>
            recordGenerationPricingEvidence(db, { rootId: 'root', generation: 1, evidence }),
          );
        }
        if (kind !== 'unmarked') {
          mark(
            db,
            kind === 'mismatched' ? '0'.repeat(64) : strictV2Encode(evidence).sha256,
            kind !== 'receipt',
          );
        }
        expect(() => adaptExperimentalPersistedGenerationPricing(db, 'root', binding)).toThrow();
      } finally {
        db.close();
      }
    },
  );
});
