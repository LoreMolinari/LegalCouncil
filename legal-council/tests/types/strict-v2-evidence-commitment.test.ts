import { describe, expect, it } from 'vitest';
import type { GenerationPricingHistoryRecord } from '../../src/types/generation-pricing-history.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import { strictV2PricedEvidenceCommitment } from '../../src/types/strict-v2-evidence-commitment.js';
import type { StrictV2History } from '../../src/types/strict-v2-history.js';

const history: StrictV2History = {
  snapshot: strictV2Encode({}),
  journal: [],
  operationReceipts: [],
  root: { id: 'root', status: 'running', revision: 1, capUsd: 10, spendUsd: 1 },
  children: [],
  attempts: [],
  calls: [],
  costs: [],
  transcripts: [],
  outcomes: [],
};

function record(generation: number, rate = 1): GenerationPricingHistoryRecord {
  return {
    rootId: 'root',
    generation,
    evidence: strictV2Encode({ rootId: 'root', generation, rate }),
  };
}

describe('strict v2 priced evidence commitment', () => {
  it('sorts records without mutating inputs and binds the entire history and evidence', () => {
    const records = [record(2), record(1)];
    const before = structuredClone(records);
    const commitment = strictV2PricedEvidenceCommitment(history, records);
    expect(records).toEqual(before);
    expect(commitment).toEqual(strictV2PricedEvidenceCommitment(history, [...records].reverse()));
    expect(commitment.sha256).not.toBe(strictV2Encode(history).sha256);
    expect(commitment.sha256).not.toBe(
      strictV2PricedEvidenceCommitment(
        { ...history, root: { ...history.root, revision: 2 } },
        records,
      ).sha256,
    );
    expect(commitment.sha256).not.toBe(
      strictV2PricedEvidenceCommitment(history, [record(2, 2), record(1)]).sha256,
    );
    expect(commitment.sha256).not.toBe(
      strictV2PricedEvidenceCommitment(history, [record(1)]).sha256,
    );
  });

  it('rejects duplicate, invalid and mismatched record identities', () => {
    for (const invalid of [
      [record(1), record(1)],
      [{ ...record(1), rootId: 'other' }],
      [{ ...record(1), generation: 0 }],
      [{ ...record(1), generation: 1.5 }],
      [{ ...record(1), generation: 2 }],
      [{ ...record(1), evidence: strictV2Encode({ rootId: 'other', generation: 1 }) }],
    ]) {
      expect(() => strictV2PricedEvidenceCommitment(history, invalid)).toThrow();
    }
  });

  it('rejects invalid, noncanonical or tampered evidence bytes', () => {
    for (const evidence of [
      { ...record(1).evidence, sha256: '0'.repeat(64) },
      { json: '{"rootId":"root", "generation":1}', sha256: '0'.repeat(64) },
      strictV2Encode(null),
      strictV2Encode([]),
    ]) {
      expect(() =>
        strictV2PricedEvidenceCommitment(history, [{ ...record(1), evidence }]),
      ).toThrow();
    }
  });
});
