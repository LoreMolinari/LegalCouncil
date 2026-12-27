import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { insertExperimentalReceipt } from '../../src/db/strict-v2-admission-schema.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import {
  getAdmissionRecord,
  reconcileResumeAdmission,
  recordResumeRefusal,
} from '../../src/services/resume-service.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from '../db/strict-v2-accepted-fixture.js';
import { strictV2Fixture } from '../db/strict-v2-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const approval = {
  requestId: 'request',
  previewToken: 'token',
  approvedCapUsd: 2,
  confirmCost: true as const,
  acknowledgeUncertainCharges: true as const,
};
const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};
const inputs = {
  compatibility,
  validate: validateStrictV2History,
  generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
  owner: { processIdentity: 'experimental-owner', handshakeNonceId: 'experimental-nonce' },
  operationId: 'experimental-resume',
};

describe('atomic resume receipt reconciliation', () => {
  it('reports a committed acceptance after reopening without changing execution state', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-receipt-service-'));
    const path = join(directory, 'history.db');
    const { db, input } = strictV2InitialFixture(path);
    try {
      publishAcceptedActorHistory(db, input);
      const terms = {
        ...approval,
        previewToken: previewStrictV2(
          db,
          'root',
          compatibility,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
        ).previewToken,
      };
      expect(reconcileResumeAdmission(db, 'root', terms)).toEqual({
        status: 'pending_or_unknown',
        admissionAllowed: false,
      });
      const accepted = admitExperimentalStrictV2(
        db,
        { version: 2, rootId: 'root', ...terms },
        inputs,
        readStrictV2AdmissionBudget,
      );
      const before = db.prepare('SELECT total_changes()').pluck().get();
      const result = { status: 'recorded', admissionAllowed: false, receipt: accepted.receipt };
      expect(getAdmissionRecord(db, 'root', terms.requestId)).toEqual(result);
      expect(reconcileResumeAdmission(db, 'root', terms)).toEqual(result);
      expect(reconcileResumeAdmission(db, 'root', { ...terms, approvedCapUsd: 1 })).toEqual({
        status: 'conflict',
        admissionAllowed: false,
      });
      expect(db.prepare('SELECT total_changes()').pluck().get()).toBe(before);
      db.close();
      const reopened = new Database(path, { readonly: true });
      try {
        expect(getAdmissionRecord(reopened, 'root', terms.requestId)).toEqual(result);
        expect(reconcileResumeAdmission(reopened, 'root', terms)).toEqual(result);
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reconciles marked refusals and withholds unmarked decisions', () => {
    const db = strictV2Fixture();
    try {
      const first = recordResumeRefusal(db, 'root', approval);
      expect(recordResumeRefusal(db, 'root', approval)).toEqual({
        replayed: true,
        refusal: first.refusal,
      });
      expect(getAdmissionRecord(db, 'root', approval.requestId)).toMatchObject({
        status: 'recorded',
        admissionAllowed: false,
        receipt: { decision: 'rejected', code: 'admission_unavailable' },
      });
      expect(reconcileResumeAdmission(db, 'root', { ...approval, previewToken: 'other' })).toEqual({
        status: 'conflict',
        admissionAllowed: false,
      });
      insertExperimentalReceipt(db, {
        approval: { version: 2, rootId: 'root', ...approval, requestId: 'old' },
        decision: 'accepted',
        code: 'accepted',
        generation: 1,
        decidedAt: 'now',
      });
      expect(reconcileResumeAdmission(db, 'root', { ...approval, requestId: 'old' })).toEqual({
        status: 'unverified',
        admissionAllowed: false,
      });
      expect(
        reconcileResumeAdmission(db, 'root', {
          ...approval,
          requestId: 'old',
          previewToken: 'other',
        }),
      ).toEqual({
        status: 'unverified',
        admissionAllowed: false,
      });
    } finally {
      db.close();
    }
  });

  it('rejects contradictory markers and refuses nested snapshots', () => {
    const db = strictV2Fixture();
    try {
      recordResumeRefusal(db, 'root', approval);
      db.prepare('INSERT INTO strict_v2_accepted_provenance VALUES (?, ?, ?)').run(
        'root',
        approval.requestId,
        '0'.repeat(64),
      );
      expect(() => getAdmissionRecord(db, 'root', approval.requestId)).toThrow(/contradictory/i);
      expect(() =>
        reconcileResumeAdmission(db, 'root', { ...approval, previewToken: 'other' }),
      ).toThrow(/contradictory/i);
      expect(() => db.transaction(() => getAdmissionRecord(db, 'root', 'missing'))()).toThrow(
        /cannot nest/,
      );
    } finally {
      db.close();
    }
  });
});
