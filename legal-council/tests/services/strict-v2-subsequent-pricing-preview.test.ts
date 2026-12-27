import type Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { recordGenerationPricingEvidence } from '../../src/db/generation-pricing-evidence.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { appendStrictV2Event } from '../../src/db/strict-v2-journal.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import {
  createGenerationPricingEvidence,
  validateGenerationPricingEvidence,
} from '../../src/engine/generation-pricing-evidence.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { prepareStrictV2GenerationPricingPreview } from '../../src/services/strict-v2-resume-preview.js';
import { strictV2Decode, strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type { StrictV2PreviewGenerationPricingContract } from '../../src/types/strict-v2-replay-contract.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from '../db/strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const date = '2026-11-15';
const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};
const contract: StrictV2PreviewGenerationPricingContract = {
  validateEvidence: (evidence, identity) =>
    validateGenerationPricingEvidence(evidence, identity).ok,
  verify: (history, binding, pricing) =>
    verifyStrictV2GenerationHistory(history, binding, {
      ...pricing,
      dates: [],
      verifyDate: () => false,
    }),
  validate: (history, binding, context, pricing) =>
    validateStrictV2GenerationPolicy(history, binding, context, {
      ...pricing,
      dates: [],
      verifyDate: () => false,
    }),
};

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
  input.snapshot.run.root.cost_cap_usd = 20;
  input.snapshot.run.children[0].cost_cap_usd = 20;
  input.snapshot.run.provider.model = policy.model;
  input.snapshot.run.provider.maxTokens = policy.maxOutputTokens;
  db.prepare("UPDATE runs SET cost_cap_usd = 20 WHERE id IN ('root', 'child')").run();
  publishAcceptedActorHistory(db, input);
  const approval = {
    version: 2,
    rootId: 'root',
    requestId: 'request-2',
    previewToken: 'preview-2',
    approvedCapUsd: 20,
    confirmCost: true,
    acknowledgeUncertainCharges: true,
  };
  const receipt = {
    approval,
    decision: 'accepted',
    code: 'accepted',
    generation: 2,
    decidedAt: 'later',
  };
  const approvalBytes = strictV2Encode(approval);
  const receiptBytes = strictV2Encode(receipt);
  strictV2Write(db, () => {
    db.prepare("UPDATE runs SET status = 'running', owner_pid = ? WHERE id = 'root'").run(
      process.pid,
    );
    db.prepare(
      "INSERT INTO strict_v2_attempts VALUES ('root', 2, ?, 'owner-2', 'nonce-2', 'active', 'later', NULL)",
    ).run(process.pid);
    db.prepare('INSERT INTO strict_v2_resume_decisions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'root',
      approval.requestId,
      Buffer.from(approvalBytes.json),
      approvalBytes.sha256,
      'accepted',
      'accepted',
      Buffer.from(receiptBytes.json),
      receiptBytes.sha256,
      2,
      'later',
    );
    db.prepare("UPDATE strict_v2_roots SET active_generation = 2 WHERE root_id = 'root'").run();
    appendStrictV2Event(
      db,
      {
        rootId: 'root',
        generation: 2,
        workerPid: process.pid,
        processIdentity: 'owner-2',
        handshakeNonceId: 'nonce-2',
        operationId: 'resume-2',
        kind: 'resume',
        arguments: {
          requestId: approval.requestId,
          previewToken: approval.previewToken,
          approvedCapUsd: approval.approvedCapUsd,
          generationPricingSha256: strictV2Encode(created.value).sha256,
        },
        createdAt: 'later',
      },
      null,
    );
    recordGenerationPricingEvidence(db, { rootId: 'root', generation: 2, evidence: created.value });
  });
  return db;
}

function drain(db: Database.Database) {
  publishStrictV2Drain(db, {
    rootId: 'root',
    generation: 2,
    workerPid: process.pid,
    processIdentity: 'owner-2',
    handshakeNonceId: 'nonce-2',
    transportDrained: true,
  });
}

describe('subsequent generation pricing preview', () => {
  it('requires explicit opt-in and proposes generation three without writes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${date}T12:00:00.000Z`));
    const db = fixture();
    try {
      drain(db);
      const before = db.prepare('SELECT total_changes()').pluck().get();
      const legacy = prepareStrictV2GenerationPricingPreview(db, 'root', compatibility, date);
      expect(legacy.preview).toMatchObject({ replayValid: false, cleanBoundary: false });
      expect(legacy.pricing).toBeNull();
      const result = prepareStrictV2GenerationPricingPreview(db, 'root', compatibility, date, {
        generationPricing: contract,
      });
      expect(result.preview).toMatchObject({
        replayValid: true,
        cleanBoundary: true,
        eligible: false,
        admissionAllowed: false,
        lifetimeCapUsd: 20,
      });
      expect(result.pricing?.ok).toBe(true);
      if (!result.pricing) throw new Error('Missing proposal');
      expect(strictV2Decode(result.pricing.evidence)).toMatchObject({
        rootId: 'root',
        generation: 3,
      });
      expect(
        prepareStrictV2GenerationPricingPreview(db, 'root', compatibility, date, {
          generationPricing: contract,
        }),
      ).toEqual(result);
      expect(db.prepare('SELECT total_changes()').pluck().get()).toBe(before);
    } finally {
      db.close();
      vi.useRealTimers();
    }
  });

  it('rejects active boundaries, bad contracts, policy failure and damaged evidence', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${date}T12:00:00.000Z`));
    const db = fixture();
    try {
      expect(
        prepareStrictV2GenerationPricingPreview(db, 'root', compatibility, date, {
          generationPricing: contract,
        }).preview.replayValid,
      ).toBe(false);
      drain(db);
      expect(
        prepareStrictV2GenerationPricingPreview(db, 'root', compatibility, date, {
          generationPricing: { ...contract, validateEvidence: () => false },
        }).pricing,
      ).toBeNull();
      expect(
        previewStrictV2(
          db,
          'root',
          compatibility,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
          undefined,
          undefined,
          {
            ...contract,
            validate: () => ({ ok: false }),
          },
        ).replayValid,
      ).toBe(false);
      expect(
        prepareStrictV2GenerationPricingPreview(
          db,
          'root',
          {
            ...compatibility,
            credentialScope: 'other',
          },
          date,
          { generationPricing: contract },
        ).pricing,
      ).toBeNull();
      db.exec(
        "DROP TRIGGER strict_v2_generation_pricing_evidence_no_update; UPDATE strict_v2_generation_pricing_evidence SET evidence_sha256 = '0000000000000000000000000000000000000000000000000000000000000000'; CREATE TRIGGER strict_v2_generation_pricing_evidence_no_update BEFORE UPDATE ON strict_v2_generation_pricing_evidence BEGIN SELECT RAISE(ABORT, 'generation pricing evidence is append-only'); END",
      );
      expect(
        prepareStrictV2GenerationPricingPreview(db, 'root', compatibility, date, {
          generationPricing: contract,
        }).pricing,
      ).toBeNull();
    } finally {
      db.close();
      vi.useRealTimers();
    }
  });
});
