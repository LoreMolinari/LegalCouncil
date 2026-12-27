import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { strictV2Fixture } from './strict-v2-fixture.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { appendStrictV2Event, type StrictV2Event } from '../../src/db/strict-v2-journal.js';
import { recordStrictV2Call, type StrictV2CallReceipt } from '../../src/db/strict-v2-calls.js';
import { collectStrictV2RawHistory } from '../../src/db/strict-v2-history.js';

const event: StrictV2Event = {
  rootId: 'root',
  generation: 1,
  workerPid: process.pid,
  processIdentity: 'identity',
  handshakeNonceId: 'nonce',
  operationId: 'op',
  kind: 'turn',
  arguments: { x: 1 },
  child: { id: 'child', expectedRevision: 0, checkpoint: { revision: 1 } },
  createdAt: 'now',
};
const call: StrictV2CallReceipt = {
  callId: 'call',
  phase: 'dispatch',
  operationId: 'dispatch',
  rootId: 'root',
  generation: 1,
  childId: 'child',
  turnOrdinal: 1,
  actorIndex: 0,
  receipt: { request: 'test' },
};
function withDb(test: (db: Database.Database, path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'lc-v2-evidence-'));
  const path = join(dir, 'test.db');
  const db = strictV2Fixture(path);
  try {
    test(db, path);
  } finally {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
function writeCall(db: Database.Database): void {
  const { callId, phase, childId, turnOrdinal, actorIndex, receipt } = call;
  strictV2Write(db, () => {
    appendStrictV2Event(
      db,
      {
        rootId: 'root',
        generation: 1,
        workerPid: process.pid,
        processIdentity: 'identity',
        handshakeNonceId: 'nonce',
        operationId: call.operationId,
        kind: 'call_dispatch',
        arguments: { callId, phase, childId, turnOrdinal, actorIndex, receipt },
        createdAt: 'now',
      },
      null,
    );
    recordStrictV2Call(db, call);
  });
}
describe('file-backed strict v2 evidence primitives (not resume admission)', () => {
  it('reconciles an unchanged persisted operation across reopening, and rejects altered journal metadata', () => {
    withDb((db, path) => {
      strictV2Write(db, () => appendStrictV2Event(db, event, { result: 'stored' }));
      db.close();
      const reopened = new Database(path);
      try {
        prepareStrictV2Writer(reopened);
        expect(strictV2Write(reopened, () => appendStrictV2Event(reopened, event, null))).toEqual({
          result: { result: 'stored' },
          revision: 1,
          replayed: true,
        });
        // External tampering for the negative control; never an ordinary writer.
        reopened.exec(
          "DROP TRIGGER strict_v2_journal_no_update; UPDATE strict_v2_journal SET operation_type = 'forged'",
        );
        expect(() =>
          strictV2Write(reopened, () => appendStrictV2Event(reopened, event, null)),
        ).toThrow(/Inconsistent/);
      } finally {
        reopened.close();
      }
    });
  });
  it('rejects a BOM-prefixed stored BLOB instead of verifying the decoded text only', () => {
    withDb((db) => {
      strictV2Write(db, () => appendStrictV2Event(db, event, null));
      const row = db
        .prepare('SELECT result_bytes FROM strict_v2_operation_receipts WHERE operation_id = ?')
        .get('op') as { result_bytes: Buffer };
      db.exec('DROP TRIGGER strict_v2_operation_receipts_no_update');
      db.prepare(
        'UPDATE strict_v2_operation_receipts SET result_bytes = ? WHERE operation_id = ?',
      ).run(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), row.result_bytes]), 'op');
      expect(() => strictV2Write(db, () => appendStrictV2Event(db, event, null))).toThrow();
    });
  });
  it('checks operation correspondence again on call-receipt replay', () => {
    withDb((db) => {
      writeCall(db);
      strictV2Write(db, () => recordStrictV2Call(db, call));
      db.exec(
        "DROP TRIGGER strict_v2_journal_no_update; UPDATE strict_v2_journal SET operation_type = 'forged'",
      );
      expect(() => strictV2Write(db, () => recordStrictV2Call(db, call))).toThrow(/operation/);
    });
  });
  it('collects a cross-owned settlement connected by call id', () => {
    withDb((db) => {
      writeCall(db);
      db.pragma('foreign_keys = OFF');
      db.prepare(
        `INSERT INTO strict_v2_call_receipts VALUES (?, 'success', ?, ?, 1, ?, 1, 0, ?, ?)`,
      ).run(
        'call',
        'foreign-op',
        'foreign-root',
        'foreign-child',
        Buffer.from('{}'),
        'a'.repeat(64),
      );
      db.prepare(
        `INSERT INTO strict_v2_journal VALUES ('foreign-root', 1, 2, 'foreign-op', 'call_success', 1,
          NULL, NULL, NULL, ?, ?, NULL, 'now')`,
      ).run(Buffer.from('{}'), 'a'.repeat(64));
      db.prepare(
        `INSERT INTO strict_v2_operation_receipts VALUES ('foreign-op', 'foreign-root', 1,
          'call_success', ?, ?, ?, ?)`,
      ).run(Buffer.from('{}'), 'a'.repeat(64), Buffer.from('{}'), 'a'.repeat(64));
      const history = collectStrictV2RawHistory(db, 'root');
      expect(history.journal).toContainEqual(
        expect.objectContaining({ operation_id: 'foreign-op' }),
      );
      expect(history.operations).toContainEqual(
        expect.objectContaining({ operation_id: 'foreign-op' }),
      );
      expect(history.calls).toHaveLength(2);
      expect(history.calls).toContainEqual(
        expect.objectContaining({ phase: 'success', root_id: 'foreign-root' }),
      );
    });
  });
});
