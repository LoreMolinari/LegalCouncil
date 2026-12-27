import { describe, expect, it } from 'vitest';
import { recordGenerationPricingEvidence } from '../../src/db/generation-pricing-evidence.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

describe('generation pricing preview guard', () => {
  it('binds unexpected evidence into the token and refuses replay', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const before = previewStrictV2(
        db,
        'root',
        compatibility,
        validateStrictV2History,
        readStrictV2AdmissionBudget,
      );
      expect(before.replayValid).toBe(true);
      strictV2Write(db, () =>
        recordGenerationPricingEvidence(db, {
          rootId: 'root',
          generation: 1,
          evidence: { unexpected: true },
        }),
      );
      const after = previewStrictV2(
        db,
        'root',
        compatibility,
        validateStrictV2History,
        readStrictV2AdmissionBudget,
      );
      expect(after).toMatchObject({ replayValid: false, admissionAllowed: false });
      expect(after.previewToken).not.toBe(before.previewToken);
    } finally {
      db.close();
    }
  });
});
