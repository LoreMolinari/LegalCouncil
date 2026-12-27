import { describe, expect, it, vi } from 'vitest';
import { adaptVerifiedStrictV2History } from '../../src/db/strict-v2-adapter-validated.js';
import { adaptStrictV2RawHistory } from '../../src/db/strict-v2-adapter.js';
import { recordGenerationPricingEvidence } from '../../src/db/generation-pricing-evidence.js';
import { validateGenerationPricingHistory } from '../../src/db/generation-pricing-history.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import {
  collectStrictV2RawHistory,
  collectStrictV2RawHistoryWithPricing,
} from '../../src/db/strict-v2-history.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import { strictV2Fixture } from './strict-v2-fixture.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';

const evidence = { version: 'example-v1', policy: { rate: 2 } };
const marker = {
  rootId: 'root',
  generation: 1,
  evidenceSha256: strictV2Encode(evidence).sha256,
};

describe('generation pricing history', () => {
  it('collects and validates evidence separately from the legacy history hash', () => {
    const db = strictV2Fixture();
    try {
      const before = collectStrictV2RawHistory(db, 'root');
      strictV2Write(db, () =>
        recordGenerationPricingEvidence(db, { rootId: 'root', generation: 1, evidence }),
      );
      const raw = collectStrictV2RawHistoryWithPricing(db, 'root');
      expect(raw.history).toEqual(before);
      const validate = vi.fn(
        (value: Readonly<Record<string, unknown>>) =>
          strictV2Encode(value).json === strictV2Encode(evidence).json,
      );
      expect(validateGenerationPricingHistory(raw, 'root', [marker], validate)).toEqual([
        { rootId: 'root', generation: 1, evidence: strictV2Encode(evidence) },
      ]);
      expect(validate).toHaveBeenCalledWith(evidence, { rootId: 'root', generation: 1 });
    } finally {
      db.close();
    }
  });

  it('permits legacy histories but fails closed for missing or mismatched marked evidence', () => {
    const db = strictV2Fixture();
    try {
      const raw = collectStrictV2RawHistoryWithPricing(db, 'root');
      expect(validateGenerationPricingHistory(raw, 'root', [], () => true)).toEqual([]);
      expect(() => validateGenerationPricingHistory(raw, 'root', [marker], () => true)).toThrow(
        /Missing or mismatched/,
      );
      strictV2Write(db, () =>
        recordGenerationPricingEvidence(db, { rootId: 'root', generation: 1, evidence }),
      );
      const recorded = collectStrictV2RawHistoryWithPricing(db, 'root');
      expect(() => validateGenerationPricingHistory(recorded, 'root', [], () => true)).toThrow(
        /Unmarked/,
      );
      expect(() =>
        validateGenerationPricingHistory(
          recorded,
          'root',
          [{ ...marker, evidenceSha256: '0'.repeat(64) }],
          () => true,
        ),
      ).toThrow(/Missing or mismatched/);
      expect(() =>
        validateGenerationPricingHistory(recorded, 'root', [marker, marker], () => true),
      ).toThrow(/marker/);
      expect(() =>
        validateGenerationPricingHistory(recorded, 'root', [marker], () => false),
      ).toThrow(/semantics/);
    } finally {
      db.close();
    }
  });

  it('rejects corrupt, orphaned, duplicated and foreign-owned evidence', () => {
    const db = strictV2Fixture();
    try {
      strictV2Write(db, () =>
        recordGenerationPricingEvidence(db, { rootId: 'root', generation: 1, evidence }),
      );
      const raw = collectStrictV2RawHistoryWithPricing(db, 'root');
      const row = raw.pricingEvidence[0];
      for (const changed of [
        { ...row, root_id: 'foreign' },
        { ...row, generation: 2 },
        { ...row, evidence_sha256: '0'.repeat(64) },
        { ...row, evidence_bytes: Buffer.from('{ "version": 1 }') },
      ]) {
        expect(() =>
          validateGenerationPricingHistory(
            { ...raw, pricingEvidence: [changed] },
            'root',
            [marker],
            () => true,
          ),
        ).toThrow();
      }
      expect(() =>
        validateGenerationPricingHistory(
          { ...raw, pricingEvidence: [row, row] },
          'root',
          [marker],
          () => true,
        ),
      ).toThrow(/identity/);
    } finally {
      db.close();
    }
  });

  it('preserves the serialized replay history used by legacy settlement receipts', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const before = strictV2Encode(adaptVerifiedStrictV2History(db, 'root')).sha256;
      strictV2Write(db, () =>
        recordGenerationPricingEvidence(db, { rootId: 'root', generation: 1, evidence }),
      );
      const raw = collectStrictV2RawHistoryWithPricing(db, 'root');
      validateGenerationPricingHistory(raw, 'root', [marker], () => true);
      expect(strictV2Encode(adaptStrictV2RawHistory(db, 'root')).sha256).toBe(before);
      expect(() => adaptVerifiedStrictV2History(db, 'root')).toThrow(/Unmarked generation pricing/);
    } finally {
      db.close();
    }
  });

  it('refuses a missing or altered v19 schema', () => {
    const db = strictV2Fixture();
    try {
      db.exec('DROP TRIGGER strict_v2_generation_pricing_evidence_no_delete');
      expect(() => collectStrictV2RawHistoryWithPricing(db, 'root')).toThrow(/schema unavailable/);
    } finally {
      db.close();
    }
  });
});
