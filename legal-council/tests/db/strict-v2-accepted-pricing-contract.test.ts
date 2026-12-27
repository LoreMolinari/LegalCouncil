import type Database from 'better-sqlite3';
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
  writeStrictV2AcceptedReceipt,
} from '../../src/db/strict-v2-accepted-receipt.js';
import { insertExperimentalReceipt } from '../../src/db/strict-v2-admission-schema.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { appendStrictV2PrespawnEvent } from '../../src/db/strict-v2-prespawn-journal.js';
import { reserveStrictV2ResumeCap } from '../../src/db/strict-v2-reservation.js';
import {
  createGenerationPricingEvidence,
  validateGenerationPricingEvidence,
} from '../../src/engine/generation-pricing-evidence.js';
import { verifyStrictV2GenerationHistory } from '../../src/engine/strict-validator-v2-generations.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type { StrictV2AcceptedPricingContract } from '../../src/types/strict-v2-replay-contract.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';

const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};
const contract: StrictV2AcceptedPricingContract = {
  compatibility,
  pricing: {
    validateEvidence: (evidence, identity) =>
      validateGenerationPricingEvidence(evidence, identity).ok,
    verify: (history, binding, pricing) =>
      verifyStrictV2GenerationHistory(history, binding, {
        ...pricing,
        dates: [],
        verifyDate: () => false,
      }),
  },
};
const approval = {
  version: 2 as const,
  rootId: 'root',
  requestId: 'priced-request',
  previewToken: 'priced-preview',
  approvedCapUsd: 2,
  confirmCost: true as const,
  acknowledgeUncertainCharges: true as const,
};
const receipt = {
  approval,
  decision: 'accepted' as const,
  code: 'accepted',
  generation: 2,
  decidedAt: 'later',
};
const date = new Date().toISOString().slice(0, 10);

function fixture() {
  const { db, input } = strictV2InitialFixture();
  const created = createGenerationPricingEvidence(
    { rootId: 'root', generation: 2 },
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
  input.snapshot.run.provider.model = policy.model;
  input.snapshot.run.provider.maxTokens = policy.maxOutputTokens;
  publishAcceptedActorHistory(db, input);
  return { db, evidence: created.value };
}

function writeAdmission(
  db: Database.Database,
  evidence: ReturnType<typeof fixture>['evidence'],
  marker = strictV2Encode(evidence).sha256,
) {
  reserveStrictV2ResumeCap(db, 'root', 2, 50);
  db.prepare("UPDATE runs SET owner_pid = NULL, heartbeat_at = NULL WHERE id = 'root'").run();
  db.prepare(
    `INSERT INTO strict_v2_attempts
     (root_id, generation, worker_pid, process_identity, handshake_nonce_id, state, started_at)
     VALUES ('root', 2, NULL, NULL, 'nonce-2', 'unbound', 'later')`,
  ).run();
  db.prepare("UPDATE strict_v2_roots SET active_generation = 2 WHERE root_id = 'root'").run();
  db.prepare(
    `INSERT INTO strict_v2_spawn_capabilities
     (root_id, generation, capability_sha256, created_at) VALUES ('root', 2, ?, 'later')`,
  ).run('a'.repeat(64));
  recordGenerationPricingEvidence(db, { rootId: 'root', generation: 2, evidence });
  appendStrictV2PrespawnEvent(db, {
    rootId: 'root',
    generation: 2,
    handshakeNonceId: 'nonce-2',
    operationId: 'priced-admission',
    kind: 'resume_admitted',
    arguments: {
      requestId: approval.requestId,
      previewToken: approval.previewToken,
      approvedCapUsd: approval.approvedCapUsd,
      generationPricingSha256: marker,
    },
    createdAt: receipt.decidedAt,
  });
  insertExperimentalReceipt(db, receipt);
  return receipt;
}

function snapshot(db: Database.Database) {
  return {
    root: db.prepare("SELECT * FROM runs WHERE id = 'root'").get(),
    strictRoot: db.prepare('SELECT * FROM strict_v2_roots').all(),
    attempts: db.prepare('SELECT * FROM strict_v2_attempts').all(),
    journal: db.prepare('SELECT * FROM strict_v2_journal').all(),
    operations: db.prepare('SELECT * FROM strict_v2_operation_receipts').all(),
    evidence: db.prepare('SELECT * FROM strict_v2_generation_pricing_evidence').all(),
    decisions: db.prepare('SELECT * FROM strict_v2_resume_decisions').all(),
    markers: db.prepare('SELECT * FROM strict_v2_accepted_provenance').all(),
  };
}

describe('priced accepted evidence contract', () => {
  it('writes atomically and reconciles diagnostically only with the explicit verifier', () => {
    const { db, evidence } = fixture();
    try {
      strictV2Write(db, () =>
        writeStrictV2AcceptedReceipt(db, approval, () => writeAdmission(db, evidence), contract),
      );
      const before = snapshot(db);
      expect(before.markers).toHaveLength(1);
      expect(() => reconcileStrictV2AcceptedEvidence(db, approval)).toThrow();
      expect(() => inspectStrictV2AtomicAcceptedReceipt(db, approval)).toThrow();
      expect(() => lookupStrictV2AtomicDecision(db, 'root', approval.requestId)).toThrow();
      expect(reconcileStrictV2AcceptedEvidence(db, approval, contract)).toEqual({
        status: 'consistent_unverified',
        admissionAllowed: false,
        receipt,
      });
      expect(inspectStrictV2AtomicAcceptedReceipt(db, approval, contract)).toEqual({
        status: 'atomic_local_receipt',
        admissionAllowed: false,
        receipt,
      });
      expect(lookupStrictV2AtomicDecision(db, 'root', approval.requestId, contract)).toEqual({
        status: 'recorded',
        admissionAllowed: false,
        receipt,
      });
      expect(reconcileStrictV2AtomicDecision(db, approval, contract)).toMatchObject({
        status: 'recorded',
        admissionAllowed: false,
      });
      expect(
        reconcileStrictV2AtomicDecision(db, { ...approval, previewToken: 'other' }, contract),
      ).toEqual({ status: 'conflict', admissionAllowed: false });
      strictV2Write(db, () => {
        expect(
          inspectStrictV2AcceptedEvidence(db, 'root', approval.requestId, contract),
        ).toMatchObject({
          status: 'consistent_unverified',
          admissionAllowed: false,
        });
        expect(
          lookupStrictV2AtomicDecisionInTransaction(db, 'root', approval.requestId, contract),
        ).toMatchObject({ status: 'recorded', admissionAllowed: false });
        expect(reconcileStrictV2AtomicDecisionInTransaction(db, approval, contract)).toMatchObject({
          status: 'recorded',
          admissionAllowed: false,
        });
      });
      expect(snapshot(db)).toEqual(before);
    } finally {
      db.close();
    }
  });

  it('rolls back reservation and all evidence on marker mismatch or semantic rejection', () => {
    const { db, evidence } = fixture();
    try {
      const before = snapshot(db);
      expect(() =>
        strictV2Write(db, () =>
          writeStrictV2AcceptedReceipt(
            db,
            approval,
            () => writeAdmission(db, evidence, '0'.repeat(64)),
            contract,
          ),
        ),
      ).toThrow();
      expect(snapshot(db)).toEqual(before);
      const rejectingContract = {
        ...contract,
        pricing: {
          ...contract.pricing,
          verify: () => {
            throw new Error('replay rejected');
          },
        },
      };
      expect(() =>
        strictV2Write(db, () =>
          writeStrictV2AcceptedReceipt(
            db,
            approval,
            () => writeAdmission(db, evidence),
            rejectingContract,
          ),
        ),
      ).toThrow(/replay rejected/);
      expect(snapshot(db)).toEqual(before);
    } finally {
      db.close();
    }
  });

  it.each([
    "UPDATE cost_events SET cost_usd = cost_usd + 1 WHERE id = 'call'",
    "DROP TRIGGER strict_v2_operation_receipts_no_update; UPDATE strict_v2_operation_receipts SET arguments_sha256 = '0000000000000000000000000000000000000000000000000000000000000000' WHERE operation_id = 'priced-admission'",
    'DROP TRIGGER strict_v2_generation_pricing_evidence_no_delete',
  ])('rejects tampered persisted history or protections', (mutation) => {
    const { db, evidence } = fixture();
    try {
      strictV2Write(db, () =>
        writeStrictV2AcceptedReceipt(db, approval, () => writeAdmission(db, evidence), contract),
      );
      db.exec(mutation);
      expect(() => reconcileStrictV2AcceptedEvidence(db, approval, contract)).toThrow();
      expect(() => inspectStrictV2AtomicAcceptedReceipt(db, approval, contract)).toThrow();
      expect(() =>
        lookupStrictV2AtomicDecision(db, 'root', approval.requestId, contract),
      ).toThrow();
      expect(() =>
        reconcileStrictV2AtomicDecision(db, { ...approval, previewToken: 'other' }, contract),
      ).toThrow();
    } finally {
      db.close();
    }
  });
});
