import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { recordStrictV2Call, type StrictV2CallReceipt } from '../../src/db/strict-v2-calls.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { appendStrictV2Event } from '../../src/db/strict-v2-journal.js';
import { strictV2Fixture } from '../db/strict-v2-fixture.js';

// Transaction-primitive test only: the strict worker bridge does not yet publish these rows.
describe('strict v2 file-backed transaction primitives', () => {
  it('rolls back a publication failure, retains a dispatch, and fences new writes after reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-strict-tx-'));
    const path = join(dir, 'test.sqlite');
    let db = strictV2Fixture(path);
    const dispatch: StrictV2CallReceipt = {
      callId: 'call',
      phase: 'dispatch',
      operationId: 'dispatch',
      rootId: 'root',
      generation: 1,
      childId: 'child',
      turnOrdinal: 1,
      actorIndex: 0,
      receipt: { request: 'fake' },
    };
    const success: StrictV2CallReceipt = {
      ...dispatch,
      phase: 'success',
      operationId: 'success',
      receipt: { result: 'answer', cost: 0, transcript: 'transcript' },
    };
    const append = (call: StrictV2CallReceipt, revision: number): boolean => {
      const event = {
        rootId: 'root',
        generation: 1,
        workerPid: process.pid,
        processIdentity: 'identity',
        handshakeNonceId: 'nonce',
        operationId: call.operationId,
        kind: `call_${call.phase}`,
        arguments: {
          callId: call.callId,
          phase: call.phase,
          childId: call.childId,
          turnOrdinal: call.turnOrdinal,
          actorIndex: call.actorIndex,
          receipt: call.receipt,
        },
        child: { id: 'child', expectedRevision: revision, checkpoint: { revision: revision + 1 } },
        createdAt: 'now',
      };
      const result = appendStrictV2Event(db, event, call.receipt);
      recordStrictV2Call(db, call);
      return result.replayed;
    };
    const count = (table: string): number =>
      db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;
    try {
      expect(strictV2Write(db, () => append(dispatch, 0))).toBe(false);
      let sends = 1;
      if (!strictV2Write(db, () => append(dispatch, 0))) sends++;
      expect(sends).toBe(1);
      expect(() =>
        strictV2Write(db, () => {
          append(success, 1);
          db.prepare(
            `INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd, input_tokens, output_tokens, total_tokens)
          VALUES ('call', 'child', 'now', 'fake', 'fake', 0, 0, 0, 0)`,
          ).run();
          db.prepare(
            `INSERT INTO transcripts (id, run_id, sequence_number, actor, act_type, content, is_ai_generated)
          VALUES ('transcript', 'child', 1, 'actor', 'written', 'answer', 1)`,
          ).run();
          throw new Error('injected publication failure');
        }),
      ).toThrow('injected publication failure');
      db.close();
      db = new Database(path);
      prepareStrictV2Writer(db);
      expect(count('cost_events')).toBe(0);
      expect(count('transcripts')).toBe(0);
      expect(count('strict_v2_journal')).toBe(1);
      expect(count('strict_v2_call_receipts')).toBe(1);
      expect(db.prepare('SELECT child_revision FROM strict_v2_checkpoints').get()).toEqual({
        child_revision: 1,
      });
      strictV2Write(db, () => {
        append(success, 1);
        db.prepare(
          `INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd, input_tokens, output_tokens, total_tokens)
          VALUES ('call', 'child', 'now', 'fake', 'fake', 0, 0, 0, 0)`,
        ).run();
        db.prepare(
          `INSERT INTO transcripts (id, run_id, sequence_number, actor, act_type, content, is_ai_generated)
          VALUES ('transcript', 'child', 1, 'actor', 'written', 'answer', 1)`,
        ).run();
      });
      db.prepare("UPDATE strict_v2_attempts SET state = 'orphaned', ended_at = 'now'").run();
      db.prepare('UPDATE strict_v2_roots SET active_generation = NULL').run();
      expect(strictV2Write(db, () => append(success, 1))).toBe(true);
      expect(() =>
        strictV2Write(db, () => append({ ...dispatch, callId: 'other', operationId: 'other' }, 2)),
      ).toThrow(/lease/);
      expect(count('cost_events')).toBe(1);
      expect(count('transcripts')).toBe(1);
      expect(count('strict_v2_call_receipts')).toBe(2);
      expect(db.prepare('SELECT child_revision FROM strict_v2_checkpoints').get()).toEqual({
        child_revision: 2,
      });
    } finally {
      if (db.open) db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
