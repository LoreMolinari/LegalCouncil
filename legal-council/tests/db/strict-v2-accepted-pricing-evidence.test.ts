import { describe, expect, it } from 'vitest';
import { recordGenerationPricingEvidence } from '../../src/db/generation-pricing-evidence.js';
import {
  inspectStrictV2AcceptedEvidence,
  reconcileStrictV2AcceptedEvidence,
} from '../../src/db/strict-v2-accepted-provenance.js';
import {
  inspectStrictV2AtomicAcceptedReceipt,
  lookupStrictV2AtomicDecision,
  lookupStrictV2AtomicDecisionInTransaction,
  reconcileStrictV2AtomicDecision,
  reconcileStrictV2AtomicDecisionInTransaction,
} from '../../src/db/strict-v2-accepted-receipt.js';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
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

function acceptedFixture() {
  const fixture = strictV2InitialFixture();
  publishAcceptedActorHistory(fixture.db, fixture.input);
  const approval = {
    version: 2 as const,
    rootId: 'root',
    requestId: 'request',
    previewToken: previewStrictV2(
      fixture.db,
      'root',
      compatibility,
      validateStrictV2History,
      readStrictV2AdmissionBudget,
    ).previewToken,
    approvedCapUsd: 2,
    confirmCost: true as const,
    acknowledgeUncertainCharges: true as const,
  };
  const result = admitExperimentalStrictV2(
    fixture.db,
    approval,
    {
      compatibility,
      validate: validateStrictV2History,
      generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
      owner: { processIdentity: 'experimental-owner', handshakeNonceId: 'experimental-nonce' },
      operationId: 'experimental-resume',
    },
    readStrictV2AdmissionBudget,
  );
  return { ...fixture, approval, receipt: result.receipt };
}

describe('accepted reconciliation with generation pricing evidence', () => {
  it.each([1, 2])(
    'rejects unmarked evidence in generation %i on every accepted read',
    (generation) => {
      const { db, approval, receipt } = acceptedFixture();
      try {
        expect(reconcileStrictV2AcceptedEvidence(db, approval)).toEqual({
          status: 'consistent_unverified',
          admissionAllowed: false,
          receipt,
        });
        expect(inspectStrictV2AtomicAcceptedReceipt(db, approval)).toEqual({
          status: 'atomic_local_receipt',
          admissionAllowed: false,
          receipt,
        });
        strictV2Write(db, () =>
          recordGenerationPricingEvidence(db, {
            rootId: 'root',
            generation,
            evidence: { version: 'unexpected' },
          }),
        );
        expect(() => reconcileStrictV2AcceptedEvidence(db, approval)).toThrow(/unmarked/i);
        expect(() => inspectStrictV2AtomicAcceptedReceipt(db, approval)).toThrow(/unmarked/i);
        expect(() => lookupStrictV2AtomicDecision(db, 'root', 'request')).toThrow(/unmarked/i);
        expect(() => reconcileStrictV2AtomicDecision(db, approval)).toThrow(/unmarked/i);
        expect(() =>
          reconcileStrictV2AtomicDecision(db, { ...approval, previewToken: 'other' }),
        ).toThrow(/unmarked/i);
        strictV2Write(db, () => {
          expect(() => inspectStrictV2AcceptedEvidence(db, 'root', 'request')).toThrow(/unmarked/i);
          expect(() => lookupStrictV2AtomicDecisionInTransaction(db, 'root', 'request')).toThrow(
            /unmarked/i,
          );
          expect(() => reconcileStrictV2AtomicDecisionInTransaction(db, approval)).toThrow(
            /unmarked/i,
          );
        });
      } finally {
        db.close();
      }
    },
  );

  it('rejects invalid v19 schema when verifying accepted evidence', () => {
    const { db, approval } = acceptedFixture();
    try {
      db.exec('DROP TRIGGER strict_v2_generation_pricing_evidence_no_delete');
      expect(() => reconcileStrictV2AcceptedEvidence(db, approval)).toThrow(/schema unavailable/i);
      expect(() => inspectStrictV2AtomicAcceptedReceipt(db, approval)).toThrow(
        /schema unavailable/i,
      );
      expect(() => lookupStrictV2AtomicDecision(db, 'root', 'request')).toThrow(
        /schema unavailable/i,
      );
    } finally {
      db.close();
    }
  });

  it('rejects malformed pricing evidence without trusting its bytes', () => {
    const { db, approval } = acceptedFixture();
    try {
      db.prepare(
        `INSERT INTO strict_v2_generation_pricing_evidence
         (root_id, generation, evidence_bytes, evidence_sha256) VALUES (?, ?, ?, ?)`,
      ).run('root', 1, Buffer.from('{}'), '0'.repeat(64));
      expect(() => reconcileStrictV2AcceptedEvidence(db, approval)).toThrow();
      expect(() => inspectStrictV2AtomicAcceptedReceipt(db, approval)).toThrow();
      expect(() => lookupStrictV2AtomicDecision(db, 'root', 'request')).toThrow();
    } finally {
      db.close();
    }
  });

  it('rolls back writes when inspection encounters unmarked pricing evidence', () => {
    const { db, approval, receipt } = acceptedFixture();
    try {
      const before = db.prepare('SELECT * FROM strict_v2_generation_pricing_evidence').all();
      expect(() =>
        strictV2Write(db, () => {
          recordGenerationPricingEvidence(db, {
            rootId: 'root',
            generation: 1,
            evidence: { version: 'unexpected' },
          });
          inspectStrictV2AcceptedEvidence(db, 'root', 'request');
        }),
      ).toThrow(/unmarked/i);
      expect(db.prepare('SELECT * FROM strict_v2_generation_pricing_evidence').all()).toEqual(
        before,
      );
      expect(reconcileStrictV2AcceptedEvidence(db, approval)).toMatchObject({ receipt });
    } finally {
      db.close();
    }
  });

  it('does not reject evidence belonging to an unrelated root', () => {
    const { db, approval, receipt } = acceptedFixture();
    try {
      db.exec(`
        INSERT INTO runs (id, case_id, parent_run_id) VALUES ('unrelated', 'case', NULL);
        INSERT INTO strict_v2_roots
          SELECT 'unrelated', protocol_version, engine_revision, launch_origin, snapshot_bytes,
            snapshot_sha256, full_cap, root_revision, active_generation
          FROM strict_v2_roots WHERE root_id = 'root';
        INSERT INTO strict_v2_attempts
          SELECT 'unrelated', generation, worker_pid, process_identity, handshake_nonce_id,
            state, started_at, ended_at
          FROM strict_v2_attempts WHERE root_id = 'root' AND generation = 1;
      `);
      strictV2Write(db, () =>
        recordGenerationPricingEvidence(db, {
          rootId: 'unrelated',
          generation: 1,
          evidence: { version: 'unexpected' },
        }),
      );
      expect(reconcileStrictV2AcceptedEvidence(db, approval)).toMatchObject({ receipt });
      expect(lookupStrictV2AtomicDecision(db, 'root', 'request')).toMatchObject({ receipt });
    } finally {
      db.close();
    }
  });
});
