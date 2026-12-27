import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { advanceTurn, createMachineState } from '../../src/engine/state-machine.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import type { ChildCheckpoint, RunStore } from '../../src/types/run-store.js';
import { strictV2InitialFixture } from './strict-v2-accepted-fixture.js';

// Synthetic history and permissive validator: this checks the transaction boundary,
// not semantic validity or readiness of the experimental protocol.
describe('strict v2 real worker transaction boundary', () => {
  for (const mode of [
    'return promise',
    'start and throw',
    'standalone',
    'commit failure',
    'settlement success',
    'settlement commit failure',
  ] as const) {
    it(mode, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'lc-worker-boundary-'));
      const path = join(dir, 'test.db');
      const { db, input } = strictV2InitialFixture(path);
      const observer = new Database(path, { readonly: true });
      try {
        strictV2Write(db, () => createStrictV2InitialHistory(db, input));
        const writes = strictV2WorkerWrites({
          db,
          generation: 1,
          processIdentity: 'test-process',
          handshakeNonceId: 'nonce',
        });
        const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
        const lease = { rootId: 'root', epoch: 1 };
        const state = createMachineState(
          input.snapshot.run.procedure,
          input.snapshot.run.root.profile,
          [],
        );
        state.status = 'running';
        const turn = advanceTurn(state);
        if (!turn) throw new Error('missing turn');
        writes.openTurn(
          owner,
          { lease, childId: 'child', expectedRevision: 1 },
          save(state, 1),
          openStrictTurn(turn, () => 1),
        );
        const notUsed = (): never => {
          throw new Error('not used');
        };
        const store: RunStore = {
          createSnapshot: notUsed,
          openTurn: notUsed,
          dispatchActor: notUsed,
          actorSucceeded: notUsed,
          actorFailed: notUsed,
          checkpointTurn: notUsed,
          finishChild: notUsed,
          readTranscript: notUsed,
          readCostEvents: notUsed,
          load: () => {
            const row = db
              .prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints WHERE child_id = ?')
              .get('child') as { checkpoint_bytes: Buffer };
            return {
              snapshot: input.snapshot.run,
              children: [JSON.parse(row.checkpoint_bytes.toString()) as ChildCheckpoint],
              recordedSpendUsd: 0,
            };
          },
        };
        if (mode === 'commit failure' || mode === 'settlement commit failure') {
          const phase = mode === 'commit failure' ? 'dispatch' : 'success';
          db.exec(`
            CREATE TABLE commit_parent (id INTEGER PRIMARY KEY);
            CREATE TABLE commit_child (parent_id INTEGER REFERENCES commit_parent(id) DEFERRABLE INITIALLY DEFERRED);
            CREATE TEMP TRIGGER fail_commit AFTER INSERT ON strict_v2_call_receipts
            WHEN NEW.phase = '${phase}' BEGIN INSERT INTO commit_child VALUES (1); END;
          `);
        }
        const success = mode === 'settlement success' || mode === 'settlement commit failure';
        let sends = 0;
        let visible: unknown[] = [];
        let committed: unknown[] = [];
        const start = () =>
          runStrictWorker({
            store,
            writes,
            owner,
            lease,
            trusted: {
              validate: () => true,
              bind: () => ({
                callOnce: async () => {
                  sends++;
                  visible = [
                    observer
                      .prepare(
                        "SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'dispatch'",
                      )
                      .pluck()
                      .get(),
                    observer
                      .prepare(
                        "SELECT count(*) FROM strict_v2_journal WHERE operation_type = 'call_dispatch'",
                      )
                      .pluck()
                      .get(),
                    observer
                      .prepare('SELECT child_revision FROM strict_v2_checkpoints')
                      .pluck()
                      .get(),
                  ];
                  if (success)
                    return {
                      content: 'result',
                      isAiGenerated: true,
                      costUsd: 1,
                      costComplete: false,
                    };
                  throw new Error('fake transport failure');
                },
                drain: async () => {},
              }),
            },
            onActorCommitted: () => {
              committed = [
                observer
                  .prepare("SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'success'")
                  .pluck()
                  .get(),
                observer
                  .prepare(
                    "SELECT count(*) FROM strict_v2_journal WHERE operation_type = 'call_success'",
                  )
                  .pluck()
                  .get(),
                observer.prepare('SELECT child_revision FROM strict_v2_checkpoints').pluck().get(),
                observer.prepare('SELECT count(*) FROM cost_events').pluck().get(),
                observer.prepare('SELECT count(*) FROM transcripts').pluck().get(),
              ];
            },
          });
        let promise: ReturnType<typeof start> | undefined;
        if (mode === 'standalone' || mode === 'commit failure' || success) promise = start();
        else
          expect(() =>
            strictV2Write(db, () => {
              promise = start();
              if (mode === 'start and throw') throw new Error('rollback');
              return promise;
            }),
          ).toThrow();
        if (!promise) throw new Error('worker did not start');
        await promise;
        const sent = mode === 'standalone' || success;
        expect(sends).toBe(sent ? 1 : 0);
        expect(visible).toEqual(sent ? [1, 1, 3] : []);
        expect(committed).toEqual(mode === 'settlement success' ? [1, 1, 4, 1, 1] : []);
        expect(
          observer
            .prepare("SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'dispatch'")
            .pluck()
            .get(),
        ).toBe(sent ? 1 : 0);
        expect(
          observer
            .prepare(
              "SELECT count(*) FROM strict_v2_journal WHERE operation_type = 'call_dispatch'",
            )
            .pluck()
            .get(),
        ).toBe(sent ? 1 : 0);
        expect(
          observer.prepare('SELECT child_revision FROM strict_v2_checkpoints').pluck().get(),
        ).toBe(mode === 'standalone' || mode === 'settlement success' ? 4 : sent ? 3 : 2);
        if (mode === 'settlement commit failure') {
          expect(observer.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(0);
          expect(observer.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(0);
          expect(
            observer
              .prepare("SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'success'")
              .pluck()
              .get(),
          ).toBe(0);
        }
      } finally {
        observer.close();
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
