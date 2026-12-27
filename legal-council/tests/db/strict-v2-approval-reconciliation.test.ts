import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { insertExperimentalReceipt } from '../../src/db/strict-v2-admission-schema.js';
import { inspectStrictV2ApprovalReconciliation } from '../../src/db/strict-v2-approval-reconciliation.js';
import {
  admitExperimentalStrictV2,
  decideStrictV2Admission,
} from '../../src/db/strict-v2-admission.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';
import { strictV2Fixture } from './strict-v2-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const approval = {
  version: 2 as const,
  rootId: 'root',
  requestId: 'request',
  previewToken: 'preview',
  approvedCapUsd: 10,
  confirmCost: true as const,
  acknowledgeUncertainCharges: true as const,
};

const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

function acceptedFixture(path?: string) {
  const fixture = strictV2InitialFixture(path);
  publishAcceptedActorHistory(fixture.db, fixture.input);
  const terms = {
    ...approval,
    previewToken: previewStrictV2(
      fixture.db,
      'root',
      compatibility,
      validateStrictV2History,
      readStrictV2AdmissionBudget,
    ).previewToken,
    approvedCapUsd: 2,
  };
  return { ...fixture, terms };
}

function accept(db: Database.Database, terms: ReturnType<typeof acceptedFixture>['terms']) {
  return admitExperimentalStrictV2(
    db,
    terms,
    {
      compatibility,
      validate: validateStrictV2History,
      generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
      owner: { processIdentity: 'untrusted-owner', handshakeNonceId: 'untrusted-nonce' },
      operationId: 'resume-2',
    },
    readStrictV2AdmissionBudget,
  );
}

describe('diagnostic strict v2 approval reconciliation', () => {
  it('keeps absence unknown and distinguishes exact terms without exposing a refusal', () => {
    const db = strictV2Fixture();
    try {
      expect(inspectStrictV2ApprovalReconciliation(db, approval)).toEqual({
        status: 'pending_or_unknown',
      });
      decideStrictV2Admission(db, approval);
      expect(inspectStrictV2ApprovalReconciliation(db, approval)).toEqual({
        status: 'unverified_match',
      });
      for (const changed of [
        { ...approval, previewToken: 'other' },
        { ...approval, approvedCapUsd: 9 },
      ]) {
        expect(inspectStrictV2ApprovalReconciliation(db, changed)).toEqual({
          status: 'unverified_mismatch',
        });
      }
      expect(
        inspectStrictV2ApprovalReconciliation(db, { ...approval, requestId: 'other' }),
      ).toEqual({ status: 'pending_or_unknown' });
    } finally {
      db.close();
    }
  });

  it('never treats an experimental acceptance as authoritative', () => {
    const { db, terms } = acceptedFixture();
    try {
      expect(accept(db, terms).receipt).toMatchObject({
        decision: 'accepted',
        code: 'accepted',
        generation: 2,
      });
      expect(inspectStrictV2ApprovalReconciliation(db, terms)).toEqual({
        status: 'unverified_match',
      });
      expect(
        inspectStrictV2ApprovalReconciliation(db, { ...terms, previewToken: 'other' }),
      ).toEqual({ status: 'unverified_mismatch' });
    } finally {
      db.close();
    }
  });

  it('treats an uncommitted decision as unknown, even when it later commits', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-approval-lookup-'));
    const path = join(directory, 'history.sqlite');
    const writer = strictV2Fixture(path);
    const reader = new Database(path, { fileMustExist: true });
    try {
      writer.pragma('journal_mode = WAL');
      writer.exec('BEGIN IMMEDIATE');
      insertExperimentalReceipt(writer, {
        approval,
        decision: 'accepted',
        code: 'accepted',
        generation: 1,
        decidedAt: 'now',
      });
      expect(inspectStrictV2ApprovalReconciliation(reader, approval)).toEqual({
        status: 'pending_or_unknown',
      });
      writer.exec('COMMIT');
      expect(inspectStrictV2ApprovalReconciliation(reader, approval)).toEqual({
        status: 'unverified_match',
      });
    } finally {
      if (writer.inTransaction) writer.exec('ROLLBACK');
      reader.close();
      writer.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('fails closed for invalid approvals, nested reads, and damaged protections', () => {
    const db = strictV2Fixture();
    try {
      expect(() =>
        inspectStrictV2ApprovalReconciliation(db, { ...approval, approvedCapUsd: -1 }),
      ).toThrow(/Invalid strict v2 approval/);
      const extraApproval = { ...approval, extra: true };
      expect(() => inspectStrictV2ApprovalReconciliation(db, extraApproval)).toThrow(
        /Invalid strict v2 approval/,
      );
      db.transaction(() => {
        expect(() => inspectStrictV2ApprovalReconciliation(db, approval)).toThrow(/cannot nest/);
      })();
      db.exec('DROP TRIGGER strict_v2_decision_no_replace');
      expect(() => inspectStrictV2ApprovalReconciliation(db, approval)).toThrow(
        /schema unavailable or invalid/,
      );
    } finally {
      db.close();
    }
  });
});
