import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { insertExperimentalReceipt } from '../../src/db/strict-v2-admission-schema.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { closeStrictV2Reconciliation } from '../../src/db/strict-v2-reconciliation-barrier.js';
import { claimStrictV2StartupIntent } from '../../src/db/strict-v2-startup-intent.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { recordResumeRefusal } from '../../src/services/resume-service.js';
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
const inputs = {
  compatibility,
  validate: validateStrictV2History,
  generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
  owner: { processIdentity: 'test-owner', handshakeNonceId: 'test-nonce' },
  operationId: 'test-resume',
};

describe('strict v2 durable startup intent', () => {
  it('survives reopening, blocks other requests, and fences a late child after reconciliation', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-startup-intent-'));
    const path = join(directory, 'history.db');
    const { db, input } = strictV2InitialFixture(path);
    try {
      publishAcceptedActorHistory(db, input);
      const approval = {
        version: 2 as const,
        rootId: 'root',
        requestId: 'request',
        previewToken: previewStrictV2(
          db,
          'root',
          compatibility,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
        ).previewToken,
        approvedCapUsd: 2,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      const nonce = claimStrictV2StartupIntent(db, approval);
      const other = new Database(path);
      try {
        prepareStrictV2Writer(other);
        expect(() =>
          claimStrictV2StartupIntent(other, { ...approval, requestId: 'other' }),
        ).toThrow(/unresolved/);
        expect(() =>
          admitExperimentalStrictV2(other, approval, inputs, readStrictV2AdmissionBudget),
        ).toThrow(/intent mismatch/);
        expect(() =>
          admitExperimentalStrictV2(
            other,
            { ...approval, requestId: 'other' },
            inputs,
            readStrictV2AdmissionBudget,
          ),
        ).toThrow(/intent mismatch/);
        expect(closeStrictV2Reconciliation(other, approval)).toMatchObject({
          status: 'recorded',
          receipt: { decision: 'rejected', code: 'admission_unavailable' },
        });
        expect(() =>
          admitExperimentalStrictV2(
            db,
            approval,
            { ...inputs, startupIntentNonce: nonce },
            readStrictV2AdmissionBudget,
          ),
        ).toThrow(/intent mismatch/);
        expect(() => claimStrictV2StartupIntent(other, approval)).toThrow(/already decided/);
        expect(claimStrictV2StartupIntent(other, { ...approval, requestId: 'other' })).toBeTruthy();
      } finally {
        other.close();
      }
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('removes the intent atomically with a committed decision', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const approval = {
        version: 2 as const,
        rootId: 'root',
        requestId: 'request',
        previewToken: previewStrictV2(
          db,
          'root',
          compatibility,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
        ).previewToken,
        approvedCapUsd: 2,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      const nonce = claimStrictV2StartupIntent(db, approval);
      const result = admitExperimentalStrictV2(
        db,
        approval,
        {
          ...inputs,
          startupIntentNonce: nonce,
        },
        readStrictV2AdmissionBudget,
      );
      expect(result.receipt.decision).toBe('accepted');
      expect(db.prepare('SELECT COUNT(*) FROM strict_v2_startup_intents').pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  });

  it('retains the fence for an unverified decision and blocks a competing request', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const approval = {
        version: 2 as const,
        rootId: 'root',
        requestId: 'request',
        previewToken: previewStrictV2(
          db,
          'root',
          compatibility,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
        ).previewToken,
        approvedCapUsd: 2,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      claimStrictV2StartupIntent(db, approval);
      insertExperimentalReceipt(db, {
        approval,
        decision: 'accepted',
        code: 'accepted',
        generation: 1,
        decidedAt: 'now',
      });
      expect(closeStrictV2Reconciliation(db, approval)).toEqual({
        status: 'unverified',
        admissionAllowed: false,
      });
      expect(() => claimStrictV2StartupIntent(db, { ...approval, requestId: 'other' })).toThrow(
        /unresolved/,
      );
      expect(db.prepare('SELECT COUNT(*) FROM strict_v2_startup_intents').pluck().get()).toBe(1);
    } finally {
      db.close();
    }
  });

  it('clears only an exact provenance-verified public refusal during reconciliation', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const approval = {
        version: 2 as const,
        rootId: 'root',
        requestId: 'request',
        previewToken: previewStrictV2(
          db,
          'root',
          compatibility,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
        ).previewToken,
        approvedCapUsd: 2,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      const nonce = claimStrictV2StartupIntent(db, approval);
      const { version: _version, rootId: _rootId, ...publicApproval } = approval;
      recordResumeRefusal(db, approval.rootId, publicApproval);
      expect(db.prepare('SELECT COUNT(*) FROM strict_v2_startup_intents').pluck().get()).toBe(1);
      expect(closeStrictV2Reconciliation(db, { ...approval, previewToken: 'different' })).toEqual({
        status: 'conflict',
        admissionAllowed: false,
      });
      expect(() => claimStrictV2StartupIntent(db, { ...approval, requestId: 'other' })).toThrow(
        /unresolved/,
      );
      expect(closeStrictV2Reconciliation(db, approval)).toMatchObject({
        status: 'recorded',
        receipt: { decision: 'rejected', code: 'admission_unavailable' },
      });
      expect(() =>
        admitExperimentalStrictV2(
          db,
          approval,
          { ...inputs, startupIntentNonce: nonce },
          readStrictV2AdmissionBudget,
        ),
      ).toThrow(/intent mismatch/);
      expect(claimStrictV2StartupIntent(db, { ...approval, requestId: 'other' })).toBeTruthy();
    } finally {
      db.close();
    }
  });

  it('rejects a case-insensitive temporary schema shadow', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const approval = {
        version: 2 as const,
        rootId: 'root',
        requestId: 'request',
        previewToken: previewStrictV2(
          db,
          'root',
          compatibility,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
        ).previewToken,
        approvedCapUsd: 2,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      db.exec('CREATE TEMP TABLE STRICT_V2_STARTUP_INTENTS (root_id TEXT)');
      expect(() => claimStrictV2StartupIntent(db, approval)).toThrow(/schema unavailable/);
      expect(db.prepare('SELECT COUNT(*) FROM main.strict_v2_startup_intents').pluck().get()).toBe(
        0,
      );
    } finally {
      db.close();
    }
  });
});
