import { describe, expect, it } from 'vitest';
import { collectStrictV2RawHistory } from '../../src/db/strict-v2-history.js';
import { appendStrictV2Event } from '../../src/db/strict-v2-journal.js';
import { recordStrictV2Call } from '../../src/db/strict-v2-calls.js';
import { recordStrictV2Decision } from '../../src/db/strict-v2-decisions.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { strictV2Fixture } from './strict-v2-fixture.js';

describe('strict v2 raw history', () => {
  it('projects every column of every evidence table without hiding required bytes', () => {
    const db = strictV2Fixture();
    try {
      const args = {
        callId: 'call',
        phase: 'dispatch',
        childId: 'child',
        turnOrdinal: 0,
        actorIndex: 0,
        receipt: {},
      };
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
            arguments: args,
            createdAt: 'now',
          },
          null,
        );
        recordStrictV2Call(db, {
          ...args,
          operationId: 'op',
          rootId: 'root',
          generation: 1,
          phase: 'dispatch',
        });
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
          code: 'disabled',
          generation: null,
          decidedAt: 'now',
        });
      });
      db.exec(`INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd)
        VALUES ('cost', 'child', 'now', 'p', 'm', 0);
        INSERT INTO transcripts (id, run_id, sequence_number, actor, act_type, content)
        VALUES ('transcript', 'child', 1, 'actor', 'written', 'content');
        INSERT INTO run_outcomes (id, run_id) VALUES ('outcome', 'child');`);
      const history = collectStrictV2RawHistory(db, 'root');
      const tables = {
        roots: 'strict_v2_roots',
        runs: 'runs',
        attempts: 'strict_v2_attempts',
        checkpoints: 'strict_v2_checkpoints',
        journal: 'strict_v2_journal',
        operations: 'strict_v2_operation_receipts',
        calls: 'strict_v2_call_receipts',
        decisions: 'strict_v2_resume_decisions',
        costs: 'cost_events',
        transcripts: 'transcripts',
        outcomes: 'run_outcomes',
      } as const;
      for (const [key, table] of Object.entries(tables)) {
        const rows = history[key as keyof typeof tables];
        expect(rows.length, table).toBeGreaterThan(0);
        const columns = (db.pragma(`table_info(${table})`) as { name: string }[])
          .map((c) => c.name)
          .sort();
        for (const row of rows) expect(Object.keys(row).sort(), table).toEqual(columns);
      }
    } finally {
      db.close();
    }
  });
  it('includes foreign-owned calls linked through a family journal or operation receipt', () => {
    const db = strictV2Fixture();
    try {
      strictV2Write(db, () => {
        for (const operationId of ['journal-link', 'receipt-link']) {
          appendStrictV2Event(
            db,
            {
              rootId: 'root',
              generation: 1,
              workerPid: process.pid,
              processIdentity: 'identity',
              handshakeNonceId: 'nonce',
              operationId,
              kind: 'call_dispatch',
              arguments: {},
              createdAt: 'now',
            },
            null,
          );
        }
      });
      // Simulate external corruption, not a supported writer: neither call claims this family.
      db.pragma('foreign_keys = OFF');
      db.exec(`DROP TRIGGER strict_v2_journal_no_update;
        UPDATE strict_v2_journal SET root_id = 'foreign' WHERE operation_id = 'receipt-link';`);
      const insert = db.prepare(`INSERT INTO strict_v2_call_receipts
        VALUES (?, 'dispatch', ?, 'foreign', 1, ?, 0, 0, x'7b7d', ?)`);
      insert.run('call-1', 'journal-link', 'foreign-child-1', 'a'.repeat(64));
      insert.run('call-2', 'receipt-link', 'foreign-child-2', 'a'.repeat(64));
      const history = collectStrictV2RawHistory(db, 'root');
      expect(history.calls).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ call_id: 'call-1', root_id: 'foreign' }),
          expect.objectContaining({ call_id: 'call-2', root_id: 'foreign' }),
        ]),
      );
      expect(history.calls).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it('collects connected records without converting prototype rows or hiding cross-ownership', () => {
    const db = strictV2Fixture();
    try {
      db.exec(`CREATE TABLE strict_runs (root_id TEXT); INSERT INTO strict_runs VALUES ('root');
        INSERT INTO runs (id,case_id) VALUES ('other','case');`);
      const root = db.prepare(
        `INSERT INTO strict_v2_roots VALUES (?, 2, 'engine', 'strict_initial_launch', x'7b7d', ?, 1, 0, NULL)`,
      );
      root.run('other', 'a'.repeat(64));
      // Deliberately corrupt ownership: a connected child claims the other root.
      db.pragma('foreign_keys = OFF');
      db.exec('DROP TRIGGER strict_v2_checkpoint_identity_immutable');
      db.exec("UPDATE strict_v2_checkpoints SET root_id = 'other' WHERE child_id = 'child'");
      db.pragma('foreign_keys = ON');
      const history = collectStrictV2RawHistory(db, 'root');
      expect(history.runs).toHaveLength(2);
      expect(history.roots).toHaveLength(1);
      expect(history.checkpoints).toEqual([
        expect.objectContaining({ child_id: 'child', root_id: 'other' }),
      ]);
      expect(history.journal).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});
