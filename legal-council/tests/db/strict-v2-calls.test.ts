import { describe, expect, it } from 'vitest';
import { appendStrictV2Event } from '../../src/db/strict-v2-journal.js';
import { recordStrictV2Call, type StrictV2CallReceipt } from '../../src/db/strict-v2-calls.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { strictV2Fixture } from './strict-v2-fixture.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';

describe('strict v2 call receipt primitives', () => {
  it.each(['rootId', 'generation', 'operationId', 'kind', 'handshakeNonceId'])(
    'rejects self-consistently rehashed envelope corruption of %s',
    (field) => {
      const db = strictV2Fixture();
      const call: StrictV2CallReceipt = {
        callId: 'call',
        phase: 'dispatch',
        operationId: 'op',
        rootId: 'root',
        generation: 1,
        childId: 'child',
        turnOrdinal: 0,
        actorIndex: 0,
        receipt: { request: 'x' },
      };
      try {
        strictV2Write(db, () => {
          appendStrictV2Event(
            db,
            {
              rootId: call.rootId,
              generation: call.generation,
              workerPid: process.pid,
              processIdentity: 'identity',
              handshakeNonceId: 'nonce',
              operationId: call.operationId,
              kind: 'call_dispatch',
              arguments: {
                callId: call.callId,
                phase: call.phase,
                childId: call.childId,
                turnOrdinal: call.turnOrdinal,
                actorIndex: call.actorIndex,
                receipt: call.receipt,
              },
              createdAt: 'now',
            },
            null,
          );
          recordStrictV2Call(db, call);
        });
        const row = db
          .prepare('SELECT arguments_bytes FROM strict_v2_journal WHERE operation_id = ?')
          .get('op') as { arguments_bytes: Buffer };
        const envelope = JSON.parse(row.arguments_bytes.toString()) as Record<string, unknown>;
        envelope[field] = field === 'generation' ? 2 : 'forged';
        const forged = strictV2Encode(envelope);
        db.exec(
          'DROP TRIGGER strict_v2_journal_no_update; DROP TRIGGER strict_v2_operation_receipts_no_update',
        );
        for (const table of ['strict_v2_journal', 'strict_v2_operation_receipts'])
          db.prepare(
            `UPDATE ${table} SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = ?`,
          ).run(Buffer.from(forged.json), forged.sha256, 'op');
        expect(() => strictV2Write(db, () => recordStrictV2Call(db, call))).toThrow(/conflict/);
      } finally {
        db.close();
      }
    },
  );

  it('refuses a new dispatch whose ID is already a cost event and rolls back the event', () => {
    const db = strictV2Fixture();
    const call: StrictV2CallReceipt = {
      callId: 'used',
      phase: 'dispatch',
      operationId: 'op',
      rootId: 'root',
      generation: 1,
      childId: 'child',
      turnOrdinal: 0,
      actorIndex: 0,
      receipt: {},
    };
    try {
      db.prepare(
        `INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd)
        VALUES ('used', 'child', 'now', 'p', 'm', 0)`,
      ).run();
      expect(() =>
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
              kind: 'call_dispatch',
              arguments: {
                callId: call.callId,
                phase: call.phase,
                childId: call.childId,
                turnOrdinal: call.turnOrdinal,
                actorIndex: call.actorIndex,
                receipt: call.receipt,
              },
              createdAt: 'now',
            },
            null,
          );
          recordStrictV2Call(db, call);
        }),
      ).toThrow(/cost event/);
      expect(db.prepare('SELECT count(*) AS n FROM strict_v2_journal').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT root_revision FROM strict_v2_roots').get()).toEqual({
        root_revision: 0,
      });
    } finally {
      db.close();
    }
  });
  it('refuses a missing receipt after fencing but allows an exact existing replay', () => {
    const db = strictV2Fixture();
    const call: StrictV2CallReceipt = {
      callId: 'call',
      phase: 'dispatch',
      operationId: 'op',
      rootId: 'root',
      generation: 1,
      childId: 'child',
      turnOrdinal: 0,
      actorIndex: 0,
      receipt: { request: 'non-secret' },
    };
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
            kind: 'call_dispatch',
            arguments: {
              callId: call.callId,
              phase: call.phase,
              childId: call.childId,
              turnOrdinal: call.turnOrdinal,
              actorIndex: call.actorIndex,
              receipt: call.receipt,
            },
            createdAt: 'now',
          },
          null,
        );
      });
      db.prepare(
        "UPDATE strict_v2_attempts SET state = 'orphaned', ended_at = 'now' WHERE root_id = 'root'",
      ).run();
      db.prepare(
        "UPDATE strict_v2_roots SET active_generation = NULL WHERE root_id = 'root'",
      ).run();
      expect(() => strictV2Write(db, () => recordStrictV2Call(db, call))).toThrow(/lease/);
      expect(db.prepare('SELECT COUNT(*) AS n FROM strict_v2_call_receipts').get()).toEqual({
        n: 0,
      });
    } finally {
      db.close();
    }

    const db2 = strictV2Fixture();
    try {
      strictV2Write(db2, () => {
        appendStrictV2Event(
          db2,
          {
            rootId: 'root',
            generation: 1,
            workerPid: process.pid,
            processIdentity: 'identity',
            handshakeNonceId: 'nonce',
            operationId: 'op',
            kind: 'call_dispatch',
            arguments: {
              callId: call.callId,
              phase: call.phase,
              childId: call.childId,
              turnOrdinal: call.turnOrdinal,
              actorIndex: call.actorIndex,
              receipt: call.receipt,
            },
            createdAt: 'now',
          },
          null,
        );
        recordStrictV2Call(db2, call);
      });
      db2
        .prepare(
          "UPDATE strict_v2_attempts SET state = 'orphaned', ended_at = 'now' WHERE root_id = 'root'",
        )
        .run();
      db2
        .prepare("UPDATE strict_v2_roots SET active_generation = NULL WHERE root_id = 'root'")
        .run();
      expect(() => strictV2Write(db2, () => recordStrictV2Call(db2, call))).not.toThrow();
    } finally {
      db2.close();
    }
  });

  it('binds dispatch and settlement to operation and actor; never permits replacement', () => {
    const db = strictV2Fixture();
    const dispatch: StrictV2CallReceipt = {
      callId: 'call',
      phase: 'dispatch',
      operationId: 'op-d',
      rootId: 'root',
      generation: 1,
      childId: 'child',
      turnOrdinal: 0,
      actorIndex: 0,
      receipt: { request: 'non-secret' },
    };
    function commit(call: StrictV2CallReceipt): void {
      strictV2Write(db, () => {
        const args = {
          callId: call.callId,
          phase: call.phase,
          childId: call.childId,
          turnOrdinal: call.turnOrdinal,
          actorIndex: call.actorIndex,
          receipt: call.receipt,
        };
        appendStrictV2Event(
          db,
          {
            rootId: call.rootId,
            generation: call.generation,
            workerPid: process.pid,
            processIdentity: 'identity',
            handshakeNonceId: 'nonce',
            operationId: call.operationId,
            kind: `call_${call.phase}`,
            arguments: args,
            createdAt: 'now',
          },
          null,
        );
        recordStrictV2Call(db, call);
      });
    }
    try {
      const success: StrictV2CallReceipt = {
        ...dispatch,
        phase: 'success',
        operationId: 'op-s',
        receipt: { result: 'invisible', cost: 0 },
      };
      expect(() => commit(success)).toThrow(/dispatch/);
      expect(db.prepare('SELECT COUNT(*) AS n FROM strict_v2_journal').get()).toEqual({ n: 0 });
      commit(dispatch);
      commit(dispatch);
      expect(() => commit({ ...success, actorIndex: 1 })).toThrow(/dispatch/);
      commit(success);
      commit(success);
      expect(() => commit({ ...success, receipt: { result: 'changed' } })).toThrow(/conflict/);
      expect(() => commit({ ...success, phase: 'failure', operationId: 'op-f' })).toThrow();
      db.pragma('recursive_triggers = OFF');
      for (const sql of [
        'UPDATE strict_v2_call_receipts SET call_id = call_id',
        'DELETE FROM strict_v2_call_receipts',
        'INSERT OR REPLACE INTO strict_v2_call_receipts SELECT * FROM strict_v2_call_receipts',
      ])
        expect(() => db.exec(sql)).toThrow();
      expect(db.prepare('SELECT COUNT(*) AS n FROM strict_v2_call_receipts').get()).toEqual({
        n: 2,
      });
    } finally {
      db.close();
    }
  });
});
