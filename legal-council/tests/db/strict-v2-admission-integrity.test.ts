import { describe, expect, it } from 'vitest';
import {
  decideStrictV2Admission,
  lookupStrictV2Admission,
} from '../../src/db/strict-v2-admission.js';
import { strictV2Fixture } from './strict-v2-fixture.js';

const approval = {
  version: 2 as const,
  rootId: 'root',
  requestId: 'request',
  previewToken: 'token',
  approvedCapUsd: 10,
  confirmCost: true as const,
  acknowledgeUncertainCharges: true as const,
};

describe('strict v2 admission evidence integrity', () => {
  for (const alteration of [
    'DROP TRIGGER strict_v2_decision_no_replace',
    'DROP TRIGGER strict_v2_resume_decisions_no_update',
    'DROP INDEX strict_v2_one_live_attempt',
    `DROP TRIGGER strict_v2_decision_no_replace;
     CREATE TRIGGER strict_v2_decision_no_replace BEFORE INSERT ON strict_v2_resume_decisions
     BEGIN SELECT 1; END;`,
  ]) {
    it(`refuses decisions and lookup after schema damage: ${alteration}`, () => {
      const db = strictV2Fixture();
      try {
        const original = decideStrictV2Admission(db, approval);
        db.exec(alteration);
        expect(() => decideStrictV2Admission(db, approval)).toThrow(
          /schema unavailable or invalid/,
        );
        expect(() => decideStrictV2Admission(db, { ...approval, requestId: 'other' })).toThrow(
          /schema unavailable or invalid/,
        );
        expect(() => lookupStrictV2Admission(db, 'root', 'request')).toThrow(
          /schema unavailable or invalid/,
        );
        expect(() => lookupStrictV2Admission(db, 'root', 'missing')).toThrow(
          /schema unavailable or invalid/,
        );
        expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(1);
        expect(original.receipt.decision).toBe('rejected');
      } finally {
        db.close();
      }
    });
  }

  it('refuses decision and lookup if foreign evidence is orphaned', () => {
    const db = strictV2Fixture();
    try {
      decideStrictV2Admission(db, approval);
      db.pragma('foreign_keys = OFF');
      db.prepare(
        `INSERT INTO strict_v2_attempts VALUES
         ('missing', 1, 42, 'identity', 'nonce', 'orphaned', 'start', 'end')`,
      ).run();
      db.pragma('foreign_keys = ON');
      expect(() => decideStrictV2Admission(db, approval)).toThrow(/schema unavailable or invalid/);
      expect(() => lookupStrictV2Admission(db, 'root', 'request')).toThrow(
        /schema unavailable or invalid/,
      );
      expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(1);
    } finally {
      db.close();
    }
  });

  it('does not replay a receipt whose canonical bytes are corrupted', () => {
    const db = strictV2Fixture();
    try {
      decideStrictV2Admission(db, approval);
      db.exec('DROP TRIGGER strict_v2_resume_decisions_no_update');
      db.prepare('UPDATE strict_v2_resume_decisions SET receipt_sha256 = ?').run('0'.repeat(64));
      const schema = db
        .prepare(
          `SELECT sql FROM sqlite_master
           WHERE name = 'strict_v2_resume_decisions_no_delete'`,
        )
        .pluck()
        .get() as string;
      db.exec(
        schema
          .replace('strict_v2_resume_decisions_no_delete', 'strict_v2_resume_decisions_no_update')
          .replace('BEFORE DELETE', 'BEFORE UPDATE'),
      );
      expect(() => decideStrictV2Admission(db, approval)).toThrow();
      expect(() => lookupStrictV2Admission(db, 'root', 'request')).toThrow();
    } finally {
      db.close();
    }
  });

  it('does not expose a receipt from an uncommitted outer transaction', () => {
    const db = strictV2Fixture();
    try {
      db.transaction(() => {
        expect(() => lookupStrictV2Admission(db, 'root', 'request')).toThrow(
          /cannot run inside another transaction/,
        );
      })();
    } finally {
      db.close();
    }
  });
});
