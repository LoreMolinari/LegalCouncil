import { describe, expect, it } from 'vitest';
import { appendStrictV2Event } from '../../src/db/strict-v2-journal.js';
import { recordStrictV2Decision } from '../../src/db/strict-v2-decisions.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { strictV2Fixture } from './strict-v2-fixture.js';

describe('strict v2 evidence immutability', () => {
  it('blocks update, delete, replace and parent/case deletion even with recursive triggers off', () => {
    const db = strictV2Fixture();
    try {
      strictV2Write(db, () => {
        appendStrictV2Event(
          db,
          {
            rootId: 'root',
            generation: 1,
            workerPid: process.pid,
            processIdentity: 'identity',
            handshakeNonceId: 'nonce',
            operationId: 'op',
            kind: 'turn',
            arguments: {},
            createdAt: 'now',
          },
          null,
        );
        recordStrictV2Decision(db, {
          approval: {
            version: 2,
            rootId: 'root',
            requestId: 'req',
            previewToken: 'token',
            approvedCapUsd: 10,
            confirmCost: true,
            acknowledgeUncertainCharges: true,
          },
          decision: 'rejected',
          code: 'stale_preview',
          generation: null,
          decidedAt: 'now',
        });
      });
      db.pragma('recursive_triggers = OFF');
      for (const table of [
        'strict_v2_journal',
        'strict_v2_operation_receipts',
        'strict_v2_resume_decisions',
      ]) {
        expect(() => db.exec(`UPDATE ${table} SET root_id = root_id`)).toThrow();
        expect(() => db.exec(`DELETE FROM ${table}`)).toThrow();
        expect(() => db.exec(`INSERT OR REPLACE INTO ${table} SELECT * FROM ${table}`)).toThrow();
      }
      for (const sql of [
        "DELETE FROM runs WHERE id = 'root'",
        "DELETE FROM runs WHERE id = 'child'",
        "DELETE FROM cases WHERE id = 'case'",
        'DELETE FROM strict_v2_roots',
        'DELETE FROM strict_v2_attempts',
        'DELETE FROM strict_v2_checkpoints',
        'INSERT OR REPLACE INTO strict_v2_roots SELECT * FROM strict_v2_roots',
        'INSERT OR REPLACE INTO strict_v2_attempts SELECT * FROM strict_v2_attempts',
        'INSERT OR REPLACE INTO strict_v2_checkpoints SELECT * FROM strict_v2_checkpoints',
      ]) {
        expect(() => db.exec(sql), sql).toThrow();
      }
      expect(db.prepare('SELECT COUNT(*) AS n FROM strict_v2_journal').get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });
});
