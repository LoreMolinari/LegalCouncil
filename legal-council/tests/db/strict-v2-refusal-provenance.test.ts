import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { lookupStrictV2AtomicDecision } from '../../src/db/strict-v2-accepted-receipt.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { recordStrictV2Decision } from '../../src/db/strict-v2-decisions.js';
import { recordStrictV2ProvenancedRefusal } from '../../src/db/strict-v2-refusal-provenance.js';
import { lookupResumeRefusal, recordResumeRefusal } from '../../src/services/resume-service.js';
import { strictV2Fixture } from './strict-v2-fixture.js';

const approval = {
  requestId: 'request',
  previewToken: 'preview',
  approvedCapUsd: 10,
  confirmCost: true as const,
  acknowledgeUncertainCharges: true as const,
};

describe('strict v2 refusal provenance', () => {
  it('withholds a refusal with contradictory acceptance after reopening the file', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-refusal-contradiction-'));
    const path = join(directory, 'history.db');
    const db = strictV2Fixture(path);
    try {
      const refusal = recordResumeRefusal(db, 'root', approval);
      expect(lookupResumeRefusal(db, 'root', approval.requestId)).toEqual(refusal.refusal);
      db.prepare(
        `INSERT INTO main.strict_v2_accepted_provenance (root_id, request_id, receipt_sha256)
         VALUES (?, ?, ?)`,
      ).run('root', approval.requestId, '0'.repeat(64));
      db.close();
      const reopened = new Database(path, { fileMustExist: true });
      try {
        expect(() => lookupResumeRefusal(reopened, 'root', approval.requestId)).toThrow(
          /contradictory strict v2 admission provenance/i,
        );
        expect(() => lookupStrictV2AtomicDecision(reopened, 'root', approval.requestId)).toThrow(
          /contradictory strict v2 admission provenance/i,
        );
        expect(
          reopened.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get(),
        ).toBe(1);
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rolls back a refusal if a conflicting marker appears during insertion', () => {
    const db = strictV2Fixture();
    try {
      db.exec(`CREATE TRIGGER conflicting_acceptance AFTER INSERT ON strict_v2_resume_decisions
        BEGIN
          INSERT INTO strict_v2_accepted_provenance (root_id, request_id, receipt_sha256)
          VALUES (NEW.root_id, NEW.request_id, NEW.receipt_sha256);
        END`);
      expect(() =>
        strictV2Write(db, () => {
          recordStrictV2ProvenancedRefusal(db, {
            approval: { version: 2, rootId: 'root', ...approval },
            decision: 'rejected',
            code: 'admission_unavailable',
            generation: null,
            decidedAt: 'now',
          });
        }),
      ).toThrow(/contradictory strict v2 admission provenance/i);
      for (const table of [
        'strict_v2_resume_decisions',
        'strict_v2_refusal_provenance',
        'strict_v2_accepted_provenance',
      ]) {
        expect(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()).toBe(0);
      }
    } finally {
      db.close();
    }
  });

  it('rolls back a refusal if its marker insertion creates a conflicting acceptance', () => {
    const db = strictV2Fixture();
    try {
      db.exec(`CREATE TRIGGER refusal_marker_cross_marker
        AFTER INSERT ON strict_v2_refusal_provenance
        BEGIN
          INSERT INTO strict_v2_accepted_provenance (root_id, request_id, receipt_sha256)
          VALUES (NEW.root_id, NEW.request_id, NEW.receipt_sha256);
        END`);
      expect(() =>
        strictV2Write(db, () =>
          recordStrictV2ProvenancedRefusal(db, {
            approval: { version: 2, rootId: 'root', ...approval },
            decision: 'rejected',
            code: 'admission_unavailable',
            generation: null,
            decidedAt: 'now',
          }),
        ),
      ).toThrow(/contradictory strict v2 admission provenance/i);
      for (const table of [
        'strict_v2_resume_decisions',
        'strict_v2_refusal_provenance',
        'strict_v2_accepted_provenance',
      ]) {
        expect(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()).toBe(0);
      }
      db.exec('DROP TRIGGER refusal_marker_cross_marker');
      expect(recordResumeRefusal(db, 'root', approval).refusal.code).toBe('admission_unavailable');
    } finally {
      db.close();
    }
  });

  it('does not backfill an earlier unverified refusal', () => {
    const db = strictV2Fixture();
    try {
      const receipt = strictV2Write(db, () =>
        recordStrictV2Decision(db, {
          approval: { version: 2, rootId: 'root', ...approval },
          decision: 'rejected',
          code: 'admission_unavailable',
          generation: null,
          decidedAt: 'now',
        }),
      );
      expect(() => strictV2Write(db, () => recordStrictV2ProvenancedRefusal(db, receipt))).toThrow(
        /cannot backfill/i,
      );
      expect(db.prepare('SELECT count(*) FROM strict_v2_refusal_provenance').pluck().get()).toBe(0);
      expect(() => lookupResumeRefusal(db, 'root', approval.requestId)).toThrow(/provenance/i);
    } finally {
      db.close();
    }
  });

  it('withholds a tampered marker even after its trigger is restored and the file reopened', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-refusal-tamper-'));
    const path = join(directory, 'history.db');
    const db = strictV2Fixture(path);
    try {
      recordResumeRefusal(db, 'root', approval);
      const trigger = db
        .prepare(
          "SELECT sql FROM main.sqlite_master WHERE name = 'strict_v2_refusal_provenance_no_update'",
        )
        .pluck()
        .get() as string;
      db.exec('DROP TRIGGER strict_v2_refusal_provenance_no_update');
      db.prepare('UPDATE strict_v2_refusal_provenance SET receipt_sha256 = ?').run('0'.repeat(64));
      db.exec(trigger);
      db.close();
      const reopened = new Database(path, { fileMustExist: true });
      try {
        expect(() => lookupResumeRefusal(reopened, 'root', approval.requestId)).toThrow(
          /lacks production refusal provenance/i,
        );
        expect(() => lookupStrictV2AtomicDecision(reopened, 'root', approval.requestId)).toThrow(
          /lacks production refusal provenance/i,
        );
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
