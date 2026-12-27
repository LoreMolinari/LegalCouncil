import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { adaptVerifiedStrictV2History } from '../../src/db/strict-v2-adapter-validated.js';
import { adaptVerifiedStrictV2GenerationHistory } from '../../src/db/strict-v2-adapter-generations.js';
import { canonicalJson, canonicalJsonSha256 } from '../../src/db/strict-v2-canonical.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import {
  observeStrictV2DeadOwner,
  recoverStrictV2DeadOwner,
} from '../../src/db/strict-v2-dead-owner-recovery.js';
import { readStrictV2DeadOwnerUncertainty } from '../../src/db/strict-v2-dead-owner-uncertainty.js';
import {
  appendStrictV2Event,
  createStrictV2InitialHistory,
} from '../../src/db/strict-v2-journal.js';
import { verifyWorkerLease } from '../../src/db/strict-v2-worker-context.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
  verifyStrictV2TerminalGenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { closeDb, openDb } from '../../src/db/connection.js';
import { strictV2Decode, strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type { StrictV2JournalEntry } from '../../src/types/strict-v2-history.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { recoverOrphanedRuns } from '../../src/services/run-recovery.js';
import { strictV2InitialFixture } from './strict-v2-accepted-fixture.js';
import { restoreStrictV2Protections } from './strict-v2-test-protections.js';

const workerPath = fileURLToPath(new URL('./strict-v2-dead-owner-worker.ts', import.meta.url));
const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

async function fixture(
  mode:
    | 'clean'
    | 'dispatch'
    | 'failure'
    | 'failure-null'
    | 'failure-partial'
    | 'success'
    | 'incomplete'
    | 'generation-2'
    | 'generation-2-dispatch' = 'dispatch',
) {
  const dir = mkdtempSync(join(tmpdir(), 'strict-v2-recovery-'));
  const path = join(dir, 'history.db');
  const child = spawn(process.execPath, [viteNodePath, workerPath, path, mode]);
  try {
    const [chunk] = await once(child.stdout, 'data');
    if (!String(chunk).includes('ready')) throw new Error('Worker did not initialize');
    const db = new Database(path);
    prepareStrictV2Writer(db);
    const observed = observeStrictV2DeadOwner(db, 'root');
    if (!observed) throw new Error('Missing observation');
    return {
      db,
      observed,
      child,
      path,
      async stop() {
        if (child.exitCode === null && child.signalCode === null) {
          const exit = once(child, 'exit');
          child.kill('SIGKILL');
          await exit;
        }
      },
      async cleanup() {
        if (child.exitCode === null && child.signalCode === null) {
          const exit = once(child, 'exit');
          child.kill('SIGKILL');
          await exit;
        }
        if (db.open) db.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function evidence(db: Database.Database, tables: string[]): string {
  return JSON.stringify(tables.map((name) => db.prepare(`SELECT * FROM ${name}`).all()));
}

const preservedTables = ['runs', 'strict_v2_checkpoints', 'strict_v2_call_receipts', 'cost_events'];
const allTables = [
  ...preservedTables,
  'strict_v2_roots',
  'strict_v2_attempts',
  'strict_v2_journal',
  'strict_v2_operation_receipts',
];

describe('strict v2 dead-owner recovery', () => {
  it('fences a dead owner after reopening through the application connection', async () => {
    const context = await fixture('dispatch');
    try {
      await context.stop();
      context.db.close();
      const db = openDb({ path: context.path });
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(db.pragma('recursive_triggers', { simple: true })).toBe(1);
      expect(db.pragma('synchronous', { simple: true })).toBe(2);
      expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(recoverOrphanedRuns(db, new LaunchRegistry())).toBe(0);
      expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('orphaned');
      expect(sumRunningCaps(db)).toBe(2);
      expect(readStrictV2DeadOwnerUncertainty(db, 'root')).toEqual([
        { childId: 'child', turnOrdinal: 1, actorIndex: 0, callId: 'call', source: 'dispatch' },
      ]);
      closeDb();
      const reopened = openDb({ path: context.path });
      expect(reopened.pragma('synchronous', { simple: true })).toBe(2);
      expect(recoverOrphanedRuns(reopened, new LaunchRegistry())).toBe(0);
      expect(sumRunningCaps(reopened)).toBe(2);
    } finally {
      closeDb();
      await context.cleanup();
    }
  });

  it('retains the reservation when a strict schema index is missing', async () => {
    const context = await fixture('dispatch');
    try {
      await context.stop();
      context.db.exec('DROP INDEX strict_v2_one_live_attempt');
      const before = evidence(context.db, allTables);
      expect(recoverOrphanedRuns(context.db, new LaunchRegistry())).toBe(0);
      expect(evidence(context.db, allTables)).toBe(before);
      expect(sumRunningCaps(context.db)).toBe(2);
    } finally {
      await context.cleanup();
    }
  });

  it('fences a dead owner through normal recovery while retaining the reservation', async () => {
    const context = await fixture('dispatch');
    try {
      const registry = new LaunchRegistry();
      expect(recoverOrphanedRuns(context.db, registry)).toBe(0);
      expect(context.db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe(
        'active',
      );
      await context.stop();
      expect(recoverOrphanedRuns(context.db, registry)).toBe(0);
      expect(context.db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe(
        'orphaned',
      );
      expect(readStrictV2DeadOwnerUncertainty(context.db, 'root')).toEqual([
        { childId: 'child', turnOrdinal: 1, actorIndex: 0, callId: 'call', source: 'dispatch' },
      ]);
      expect(sumRunningCaps(context.db)).toBe(2);
      expect(context.db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe(
        'running',
      );
      expect(recoverOrphanedRuns(context.db, registry)).toBe(0);
    } finally {
      await context.cleanup();
    }
  });

  it('does not fence a strict owner when its run is locally registered', async () => {
    const context = await fixture('clean');
    try {
      await context.stop();
      const registry = new LaunchRegistry();
      registry.register('root', { stopGracefully() {}, done: Promise.resolve() });
      expect(recoverOrphanedRuns(context.db, registry)).toBe(0);
      expect(context.db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe(
        'active',
      );
      expect(sumRunningCaps(context.db)).toBe(2);
    } finally {
      await context.cleanup();
    }
  });

  it.each([
    'dispatch',
    'failure',
    'failure-null',
    'failure-partial',
    'generation-2-dispatch',
  ] as const)(
    'replays %s uncertainty after a dead owner without authorizing resume',
    async (mode) => {
      const context = await fixture(mode);
      try {
        await context.stop();
        expect(recoverStrictV2DeadOwner(context.db, context.observed)).toBe(true);
        const before = evidence(context.db, allTables);
        const generations = {
          replay: replayStrictV2Generations,
          verify: verifyStrictV2GenerationHistory,
        };
        const verify = (db: Database.Database) =>
          adaptVerifiedStrictV2GenerationHistory(db, 'root', binding, generations);
        const result = verify(context.db);
        expect(result.admissionAllowed).toBe(false);
        expect(result.state.attempts.at(-1)?.state).toBe('orphaned');
        expect(result.state.calls.at(-1)).toMatchObject({
          callId: mode === 'generation-2-dispatch' ? 'call-2' : 'call',
          state: mode.startsWith('failure') ? 'uncertain' : 'dispatched',
        });
        expect(result.history.root.spendUsd).toBe(
          mode === 'failure'
            ? 0.000001
            : mode === 'failure-partial'
              ? 0.1
              : mode === 'generation-2-dispatch'
                ? 0.000001
                : 0,
        );
        expect(() => verifyStrictV2TerminalGenerationHistory(result.history, binding)).toThrow();
        expect(validateStrictV2History(result.history, binding).ok).toBe(false);
        const forged = structuredClone(result.history);
        const previous = forged.journal.at(-1)!;
        const resume = strictV2Encode({
          version: 2,
          rootId: 'root',
          revision: forged.journal.length + 1,
          generation: context.observed.generation + 1,
          operationId: 'forged-resume',
          previousSha256: previous.sha256,
          event: {
            type: 'resume',
            requestId: 'forged',
            previewToken: 'forged',
            approvedCapUsd: 2,
            ownerPid: 123,
            processIdentity: 'forged',
          },
        });
        forged.journal.push(resume);
        forged.operationReceipts.push({
          operationId: 'forged-resume',
          journalSha256: resume.sha256,
        });
        expect(() => replayStrictV2Generations(forged)).toThrow();
        expect(sumRunningCaps(context.db)).toBe(2);
        expect(evidence(context.db, allTables)).toBe(before);
        context.db.close();
        const reopened = new Database(context.path);
        try {
          expect(verify(reopened).state.calls.at(-1)?.state).toBe(
            mode.startsWith('failure') ? 'uncertain' : 'dispatched',
          );
          expect(sumRunningCaps(reopened)).toBe(2);
        } finally {
          reopened.close();
        }
      } finally {
        await context.cleanup();
      }
    },
  );

  it.each([
    [
      'failure receipt',
      "DROP TRIGGER strict_v2_call_receipts_no_delete; DELETE FROM strict_v2_call_receipts WHERE phase = 'failure'",
    ],
    ['recorded cost', "UPDATE cost_events SET cost_usd = cost_usd + 1 WHERE id = 'call'"],
    [
      'orphan timestamp',
      "DROP TRIGGER strict_v2_journal_no_update; UPDATE strict_v2_journal SET created_at = 'altered' WHERE operation_id LIKE 'recovery-v2:%'",
    ],
  ])('rejects a corrupted %s during replay', async (_description, sql) => {
    const context = await fixture('failure');
    try {
      await context.stop();
      expect(recoverStrictV2DeadOwner(context.db, context.observed)).toBe(true);
      context.db.pragma('foreign_keys = OFF');
      context.db.exec(sql);
      const before = evidence(context.db, allTables);
      expect(() =>
        adaptVerifiedStrictV2GenerationHistory(context.db, 'root', binding, {
          replay: replayStrictV2Generations,
          verify: verifyStrictV2GenerationHistory,
        }),
      ).toThrow();
      expect(evidence(context.db, allTables)).toBe(before);
      expect(sumRunningCaps(context.db)).toBe(2);
    } finally {
      await context.cleanup();
    }
  });

  it('rejects a forged failure checkpoint without changing the reservation', async () => {
    const context = await fixture('failure');
    try {
      await context.stop();
      expect(recoverStrictV2DeadOwner(context.db, context.observed)).toBe(true);
      const result = adaptVerifiedStrictV2GenerationHistory(context.db, 'root', binding, {
        replay: replayStrictV2Generations,
        verify: verifyStrictV2GenerationHistory,
      });
      const history = structuredClone(result.history);
      const index = history.journal.findIndex(
        (bytes) => (strictV2Decode(bytes) as StrictV2JournalEntry).event.type === 'failure',
      );
      const entry = strictV2Decode(history.journal[index]) as StrictV2JournalEntry;
      if (entry.event.type !== 'failure') throw new Error('Missing failure');
      entry.event.checkpointSha256 = '0'.repeat(64);
      history.journal[index] = strictV2Encode(entry);
      const following = strictV2Decode(history.journal[index + 1]) as StrictV2JournalEntry;
      following.previousSha256 = history.journal[index].sha256;
      history.journal[index + 1] = strictV2Encode(following);
      for (const [position, bytes] of history.journal.entries()) {
        const operation = strictV2Decode(bytes) as StrictV2JournalEntry;
        history.operationReceipts.find(
          (receipt) => receipt.operationId === operation.operationId,
        )!.journalSha256 = history.journal[position].sha256;
      }
      expect(() => replayStrictV2Generations(history)).toThrow();
      expect(sumRunningCaps(context.db)).toBe(2);
    } finally {
      await context.cleanup();
    }
  });

  it('fences a dead second-generation worker without releasing its reservation', async () => {
    const context = await fixture('generation-2');
    const { db, observed } = context;
    try {
      expect(observed.generation).toBe(2);
      const before = evidence(db, preservedTables);
      expect(recoverStrictV2DeadOwner(db, observed)).toBe(false);
      await context.stop();
      expect(recoverStrictV2DeadOwner(db, { ...observed, generation: 1 })).toBe(false);
      expect(recoverStrictV2DeadOwner(db, observed)).toBe(true);
      expect(recoverStrictV2DeadOwner(db, observed)).toBe(false);
      expect(evidence(db, preservedTables)).toBe(before);
      expect(
        db.prepare('SELECT generation, state FROM strict_v2_attempts ORDER BY generation').all(),
      ).toEqual([
        { generation: 1, state: 'drained' },
        { generation: 2, state: 'orphaned' },
      ]);
      expect(
        db
          .prepare(
            'SELECT generation, operation_type FROM strict_v2_journal ORDER BY root_revision DESC LIMIT 1',
          )
          .get(),
      ).toEqual({ generation: 2, operation_type: 'drain' });
      expect(db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get()).toEqual({
        status: 'running',
        cost_cap_usd: 2,
      });
      expect(readStrictV2DeadOwnerUncertainty(db, 'root')).toEqual([]);
      expect(() =>
        verifyWorkerLease(
          {
            db,
            generation: 2,
            processIdentity: observed.processIdentity,
            handshakeNonceId: observed.handshakeNonceId,
          },
          {
            pid: observed.workerPid,
            processIdentity: observed.processIdentity,
            handshakeId: observed.handshakeNonceId,
          },
          { rootId: 'root', epoch: 2 },
        ),
      ).toThrow('attempt is orphaned');
    } finally {
      await context.cleanup();
    }
  });

  it('reports a second-generation dispatched call without hiding prior successful calls', async () => {
    const context = await fixture('generation-2-dispatch');
    try {
      await context.stop();
      expect(recoverStrictV2DeadOwner(context.db, context.observed)).toBe(true);
      const expected = [
        { childId: 'child', turnOrdinal: 2, actorIndex: 0, callId: 'call-2', source: 'dispatch' },
      ];
      expect(readStrictV2DeadOwnerUncertainty(context.db, 'root')).toEqual(expected);
      context.db.close();
      const reopened = new Database(context.path);
      try {
        expect(readStrictV2DeadOwnerUncertainty(reopened, 'root')).toEqual(expected);
        expect(
          reopened.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get(),
        ).toEqual({ status: 'running', cost_cap_usd: 2 });
      } finally {
        reopened.close();
      }
    } finally {
      await context.cleanup();
    }
  });

  it.each([
    [
      'prior dispatch receipt',
      "DROP TRIGGER strict_v2_call_receipts_no_delete; DELETE FROM strict_v2_call_receipts WHERE generation = 1 AND phase = 'dispatch'",
    ],
    [
      'prior success operation',
      "DROP TRIGGER strict_v2_operation_receipts_no_delete; DELETE FROM strict_v2_operation_receipts WHERE generation = 1 AND kind = 'call_success'",
    ],
    [
      'prior journal entry',
      "DROP TRIGGER strict_v2_journal_no_delete; DELETE FROM strict_v2_journal WHERE generation = 1 AND operation_type = 'call_success'",
    ],
    [
      'prior decision',
      'DROP TRIGGER strict_v2_resume_decisions_no_delete; DELETE FROM strict_v2_resume_decisions WHERE generation = 2',
    ],
    [
      'prior call identity',
      "DROP TRIGGER strict_v2_call_receipts_no_update; UPDATE strict_v2_call_receipts SET actor_index = 1 WHERE generation = 1 AND phase = 'success'",
    ],
    [
      'cross-generation call identity',
      "DROP TRIGGER strict_v2_call_receipts_no_update; UPDATE strict_v2_call_receipts SET generation = 2 WHERE generation = 1 AND phase = 'success'",
    ],
    [
      'prior owner identity',
      "DROP TRIGGER strict_v2_attempt_identity_immutable; UPDATE strict_v2_attempts SET process_identity = 'altered' WHERE generation = 1",
    ],
  ])('rejects missing or altered %s', async (_description, sql) => {
    const context = await fixture('generation-2-dispatch');
    try {
      await context.stop();
      expect(recoverStrictV2DeadOwner(context.db, context.observed)).toBe(true);
      context.db.pragma('foreign_keys = OFF');
      context.db.exec(sql);
      const before = evidence(context.db, allTables);
      expect(() => readStrictV2DeadOwnerUncertainty(context.db, 'root')).toThrow();
      expect(evidence(context.db, allTables)).toBe(before);
      expect(
        context.db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get(),
      ).toEqual({ status: 'running', cost_cap_usd: 2 });
    } finally {
      await context.cleanup();
    }
  });

  it('rejects a prior success ordered before its dispatch', async () => {
    const context = await fixture('generation-2');
    try {
      await context.stop();
      expect(recoverStrictV2DeadOwner(context.db, context.observed)).toBe(true);
      context.db.exec(`
        DROP TRIGGER strict_v2_journal_no_update;
        UPDATE strict_v2_journal SET root_revision = 100 WHERE generation = 1 AND operation_type = 'call_dispatch';
        UPDATE strict_v2_journal SET root_revision = 3 WHERE generation = 1 AND operation_type = 'call_success';
        UPDATE strict_v2_journal SET root_revision = 4 WHERE root_revision = 100;
      `);
      expect(() => readStrictV2DeadOwnerUncertainty(context.db, 'root')).toThrow();
    } finally {
      await context.cleanup();
    }
  });

  it.each(['dispatch', 'failure'] as const)(
    'rejects an unresolved prior-generation %s hidden by a later checkpoint',
    async (phase) => {
      const context = await fixture('generation-2');
      try {
        await context.stop();
        expect(recoverStrictV2DeadOwner(context.db, context.observed)).toBe(true);
        context.db.pragma('foreign_keys = OFF');
        context.db.exec(`
          DROP TRIGGER strict_v2_call_receipts_no_delete;
          DELETE FROM strict_v2_call_receipts WHERE generation = 1 AND phase = 'success';
        `);
        if (phase === 'failure') {
          const receipt = { error: 'provider failed', cost: null };
          context.db.exec(
            'DROP TRIGGER strict_v2_journal_no_update; DROP TRIGGER strict_v2_operation_receipts_no_update',
          );
          const entry = context.db
            .prepare(
              "SELECT * FROM strict_v2_journal WHERE generation = 1 AND operation_type = 'call_success'",
            )
            .get() as {
            operation_id: string;
            arguments_bytes: Buffer;
          };
          const envelope = JSON.parse(entry.arguments_bytes.toString());
          envelope.kind = 'call_failure';
          envelope.arguments.phase = 'failure';
          envelope.arguments.receipt = receipt;
          envelope.child.checkpoint.openTurn.actors[0].progress = {
            state: 'uncertain',
            callId: 'call',
            error: 'provider failed',
          };
          const bytes = Buffer.from(canonicalJson(envelope));
          const hash = canonicalJsonSha256(envelope);
          context.db
            .prepare(
              "UPDATE strict_v2_journal SET operation_type = 'call_failure', arguments_bytes = ?, arguments_sha256 = ?, checkpoint_sha256 = ? WHERE operation_id = ?",
            )
            .run(bytes, hash, canonicalJsonSha256(envelope.child.checkpoint), entry.operation_id);
          context.db
            .prepare(
              "UPDATE strict_v2_operation_receipts SET kind = 'call_failure', arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = ?",
            )
            .run(bytes, hash, entry.operation_id);
          context.db
            .prepare(
              "INSERT INTO strict_v2_call_receipts VALUES ('call', 'failure', ?, 'root', 1, 'child', 1, 0, ?, ?)",
            )
            .run(
              entry.operation_id,
              Buffer.from(canonicalJson(receipt)),
              canonicalJsonSha256(receipt),
            );
        } else {
          context.db.exec(`
            DROP TRIGGER strict_v2_journal_no_delete;
            DROP TRIGGER strict_v2_operation_receipts_no_delete;
            DELETE FROM strict_v2_operation_receipts WHERE generation = 1 AND kind = 'call_success';
            DELETE FROM strict_v2_journal WHERE generation = 1 AND operation_type = 'call_success';
            DROP TRIGGER strict_v2_journal_no_update;
            UPDATE strict_v2_journal SET root_revision = root_revision - 1 WHERE root_revision > 4;
            UPDATE strict_v2_roots SET root_revision = root_revision - 1;
          `);
        }
        const before = evidence(context.db, allTables);
        expect(() => readStrictV2DeadOwnerUncertainty(context.db, 'root')).toThrow();
        expect(evidence(context.db, allTables)).toBe(before);
      } finally {
        await context.cleanup();
      }
    },
  );

  it.each(['clean', 'dispatch', 'failure', 'success'] as const)(
    'fences a dead owner with %s evidence while retaining the reservation',
    async (mode) => {
      const context = await fixture(mode);
      const { db, observed } = context;
      try {
        const before = evidence(db, preservedTables);
        expect(() => readStrictV2DeadOwnerUncertainty(db, 'root')).toThrow('orphan unavailable');
        expect(recoverStrictV2DeadOwner(db, observed)).toBe(false);
        await context.stop();
        expect(recoverStrictV2DeadOwner(db, observed)).toBe(true);
        expect(recoverStrictV2DeadOwner(db, observed)).toBe(false);
        expect(observeStrictV2DeadOwner(db, 'root')).toBeNull();
        expect(evidence(db, preservedTables)).toBe(before);
        expect(db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get()).toEqual(
          {
            status: 'running',
            cost_cap_usd: 2,
          },
        );
        expect(db.prepare('SELECT state, ended_at FROM strict_v2_attempts').get()).toMatchObject({
          state: 'orphaned',
          ended_at: expect.any(String),
        });
        expect(
          db.prepare('SELECT root_revision, active_generation FROM strict_v2_roots').get(),
        ).toEqual({
          root_revision: observed.rootRevision + 1,
          active_generation: observed.generation,
        });
        expect(
          db
            .prepare(
              'SELECT operation_type FROM strict_v2_journal ORDER BY root_revision DESC LIMIT 1',
            )
            .get(),
        ).toEqual({
          operation_type: 'drain',
        });
        expect(() =>
          verifyWorkerLease(
            {
              db,
              generation: observed.generation,
              processIdentity: observed.processIdentity,
              handshakeNonceId: observed.handshakeNonceId,
            },
            {
              pid: observed.workerPid,
              processIdentity: observed.processIdentity,
              handshakeId: observed.handshakeNonceId,
            },
            { rootId: observed.rootId, epoch: observed.generation },
          ),
        ).toThrow('attempt is orphaned');
        expect(db.prepare('SELECT phase FROM strict_v2_call_receipts').all()).toEqual(
          mode === 'clean'
            ? []
            : [
                { phase: 'dispatch' },
                ...(mode === 'failure' || mode === 'success' ? [{ phase: mode }] : []),
              ],
        );
        expect(readStrictV2DeadOwnerUncertainty(db, 'root')).toEqual(
          mode === 'dispatch' || mode === 'failure'
            ? [{ childId: 'child', turnOrdinal: 1, actorIndex: 0, callId: 'call', source: mode }]
            : [],
        );
        db.close();
        const reopened = new Database(context.path);
        try {
          expect(reopened.prepare('SELECT state FROM strict_v2_attempts').get()).toEqual({
            state: 'orphaned',
          });
          expect(readStrictV2DeadOwnerUncertainty(reopened, 'root')).toEqual(
            mode === 'dispatch' || mode === 'failure'
              ? [{ childId: 'child', turnOrdinal: 1, actorIndex: 0, callId: 'call', source: mode }]
              : [],
          );
          let accepted = false;
          try {
            accepted = validateStrictV2History(
              adaptVerifiedStrictV2History(reopened, 'root'),
              binding,
            ).ok;
          } catch {
            accepted = false;
          }
          expect(accepted).toBe(false);
        } finally {
          reopened.close();
        }
      } finally {
        await context.cleanup();
      }
    },
  );

  it('refuses inconclusive liveness errors and its own PID', async () => {
    const context = await fixture();
    const { db, observed } = context;
    try {
      const before = evidence(db, allTables);
      for (const code of ['EPERM', 'EACCES', 'EINVAL']) {
        const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
          throw Object.assign(new Error(code), { code });
        });
        expect(recoverStrictV2DeadOwner(db, observed)).toBe(false);
        kill.mockRestore();
      }
      expect(recoverStrictV2DeadOwner(db, { ...observed, workerPid: process.pid })).toBe(false);
      expect(evidence(db, allTables)).toBe(before);
    } finally {
      vi.restoreAllMocks();
      await context.cleanup();
    }
  });

  it.each(['revision', 'heartbeat', 'generation', 'owner', 'state'] as const)(
    'refuses stale %s observations before checking PID',
    async (field) => {
      const context = await fixture();
      const { db, observed } = context;
      try {
        if (field === 'revision')
          db.exec('UPDATE strict_v2_roots SET root_revision = root_revision + 1');
        if (field === 'heartbeat')
          db.exec("UPDATE runs SET heartbeat_at = 'changed' WHERE id = 'root'");
        if (field === 'generation') db.exec('UPDATE strict_v2_roots SET active_generation = NULL');
        if (field === 'owner') db.exec("UPDATE runs SET owner_pid = 42 WHERE id = 'root'");
        if (field === 'state') db.exec("UPDATE strict_v2_attempts SET state = 'draining'");
        const before = evidence(db, allTables);
        const kill = vi.spyOn(process, 'kill');
        expect(recoverStrictV2DeadOwner(db, observed)).toBe(false);
        expect(kill).not.toHaveBeenCalled();
        expect(evidence(db, allTables)).toBe(before);
      } finally {
        vi.restoreAllMocks();
        await context.cleanup();
      }
    },
  );

  it.each([
    'DROP TABLE strict_v2_resume_decisions',
    'DROP INDEX strict_v2_one_live_attempt',
    'DROP TRIGGER strict_v2_attempt_identity_immutable',
    'DROP TRIGGER strict_v2_journal_no_delete; CREATE TRIGGER strict_v2_journal_no_delete BEFORE DELETE ON strict_v2_journal BEGIN SELECT 1; END',
  ])('refuses damaged schema: %s', async (sql) => {
    const context = await fixture();
    try {
      await context.stop();
      context.db.exec(sql);
      expect(observeStrictV2DeadOwner(context.db, 'root')).toBeNull();
      expect(recoverStrictV2DeadOwner(context.db, context.observed)).toBe(false);
    } finally {
      await context.cleanup();
    }
  });

  it('refuses malformed observations, nested transactions, and unsafe pragmas', async () => {
    const context = await fixture();
    const { db, observed } = context;
    try {
      await context.stop();
      for (const workerPid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
        expect(recoverStrictV2DeadOwner(db, { ...observed, workerPid })).toBe(false);
      for (const generation of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
        expect(recoverStrictV2DeadOwner(db, { ...observed, generation })).toBe(false);
      expect(
        recoverStrictV2DeadOwner(db, { ...observed, rootRevision: Number.MAX_SAFE_INTEGER }),
      ).toBe(false);
      expect(db.transaction(() => recoverStrictV2DeadOwner(db, observed))()).toBe(false);
      for (const pragma of [
        'foreign_keys = OFF',
        'recursive_triggers = OFF',
        'synchronous = NORMAL',
      ]) {
        db.pragma(pragma);
        expect(recoverStrictV2DeadOwner(db, observed)).toBe(false);
        prepareStrictV2Writer(db);
      }
    } finally {
      await context.cleanup();
    }
  });

  it('rolls back all evidence if recovery fails mid-transaction', async () => {
    const context = await fixture();
    const { db, observed } = context;
    try {
      await context.stop();
      db.exec(
        "CREATE TRIGGER fail_recovery BEFORE UPDATE ON strict_v2_attempts BEGIN SELECT RAISE(ABORT, 'injected failure'); END",
      );
      const before = evidence(db, allTables);
      expect(() => recoverStrictV2DeadOwner(db, observed)).toThrow('injected failure');
      expect(evidence(db, allTables)).toBe(before);
    } finally {
      await context.cleanup();
    }
  });

  it('refuses unsafe SQLite memory journal mode', async () => {
    const context = await fixture();
    const { db, observed } = context;
    try {
      await context.stop();
      db.pragma('journal_mode = DELETE');
      db.pragma('journal_mode = MEMORY');
      expect(db.pragma('journal_mode', { simple: true })).toBe('memory');
      const before = evidence(db, allTables);
      expect(recoverStrictV2DeadOwner(db, observed)).toBe(false);
      expect(evidence(db, allTables)).toBe(before);
    } finally {
      await context.cleanup();
    }
  });

  it('rejects corrupt checkpoints instead of hiding uncertain calls', async () => {
    const context = await fixture();
    const { db, observed } = context;
    try {
      await context.stop();
      expect(recoverStrictV2DeadOwner(db, observed)).toBe(true);
      db.exec("UPDATE strict_v2_checkpoints SET checkpoint_sha256 = printf('%064d', 0)");
      expect(() => readStrictV2DeadOwnerUncertainty(db, 'root')).toThrow();
    } finally {
      await context.cleanup();
    }
  });

  it.each([
    [
      'missing recovery receipt',
      "DROP TRIGGER strict_v2_operation_receipts_no_delete; DELETE FROM strict_v2_operation_receipts WHERE operation_id LIKE 'recovery-v2:%'",
    ],
    [
      'altered recovery timestamp',
      "DROP TRIGGER strict_v2_journal_no_update; UPDATE strict_v2_journal SET created_at = 'altered' WHERE operation_id LIKE 'recovery-v2:%'",
    ],
    [
      'altered recovery identity',
      "DROP TRIGGER strict_v2_attempt_identity_immutable; UPDATE strict_v2_attempts SET process_identity = 'altered'",
    ],
    [
      'altered recovery receipt result',
      "DROP TRIGGER strict_v2_operation_receipts_no_update; UPDATE strict_v2_operation_receipts SET result_bytes = x'7b7d', result_sha256 = '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a' WHERE operation_id LIKE 'recovery-v2:%'",
    ],
  ])('rejects %s after reopening a crashed owner', async (_description, sql) => {
    const context = await fixture('dispatch');
    try {
      await context.stop();
      expect(recoverStrictV2DeadOwner(context.db, context.observed)).toBe(true);
      context.db.exec(sql);
      const name = /DROP TRIGGER (\w+)/.exec(sql)?.[1];
      if (!name) throw new Error('Missing test protection');
      restoreStrictV2Protections(context.db, [name]);
      const before = evidence(context.db, allTables);
      context.db.close();
      const reopened = new Database(context.path);
      try {
        expect(() => readStrictV2DeadOwnerUncertainty(reopened, 'root')).toThrow(
          'Incomplete strict v2 orphan fence',
        );
        expect(evidence(reopened, allTables)).toBe(before);
        expect(
          reopened.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get(),
        ).toEqual({ status: 'running', cost_cap_usd: 2 });
      } finally {
        reopened.close();
      }
    } finally {
      await context.cleanup();
    }
  });

  it('rejects incomplete success rather than reporting no uncertainty', async () => {
    const context = await fixture('incomplete');
    const { db, observed } = context;
    try {
      await context.stop();
      const before = evidence(db, preservedTables);
      expect(recoverStrictV2DeadOwner(db, observed)).toBe(true);
      expect(evidence(db, preservedTables)).toBe(before);
      expect(() => readStrictV2DeadOwnerUncertainty(db, 'root')).toThrow(
        'Incomplete strict v2 success',
      );
    } finally {
      await context.cleanup();
    }
  });

  it('rejects a rehashed checkpoint that hides its dispatched call', async () => {
    const context = await fixture();
    const { db, observed } = context;
    try {
      await context.stop();
      expect(recoverStrictV2DeadOwner(db, observed)).toBe(true);
      const row = db.prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints').get() as {
        checkpoint_bytes: Buffer;
      };
      const checkpoint = JSON.parse(row.checkpoint_bytes.toString());
      checkpoint.openTurn.actors[0].progress = { state: 'pending' };
      db.prepare(
        'UPDATE strict_v2_checkpoints SET checkpoint_bytes = ?, checkpoint_sha256 = ?',
      ).run(Buffer.from(canonicalJson(checkpoint)), canonicalJsonSha256(checkpoint));
      expect(() => readStrictV2DeadOwnerUncertainty(db, 'root')).toThrow('checkpoint');
    } finally {
      await context.cleanup();
    }
  });

  it('rejects a call receipt that disagrees with its immutable operation', async () => {
    const context = await fixture();
    const { db, observed } = context;
    try {
      await context.stop();
      expect(recoverStrictV2DeadOwner(db, observed)).toBe(true);
      db.exec('DROP TRIGGER strict_v2_call_receipts_no_update');
      const receipt = { fabricated: true };
      db.prepare('UPDATE strict_v2_call_receipts SET receipt_bytes = ?, receipt_sha256 = ?').run(
        Buffer.from(canonicalJson(receipt)),
        canonicalJsonSha256(receipt),
      );
      restoreStrictV2Protections(db, ['strict_v2_call_receipts_no_update']);
      expect(() => readStrictV2DeadOwnerUncertainty(db, 'root')).toThrow(
        'Invalid strict v2 dispatch receipt',
      );
    } finally {
      await context.cleanup();
    }
  });

  it('rejects a fabricated settlement that hides an unresolved dispatch', async () => {
    const context = await fixture('success');
    const { db, observed } = context;
    try {
      await context.stop();
      expect(recoverStrictV2DeadOwner(db, observed)).toBe(true);
      db.exec('DROP TRIGGER strict_v2_call_receipts_no_update');
      db.prepare(
        "UPDATE strict_v2_call_receipts SET actor_index = 1 WHERE phase = 'success'",
      ).run();
      expect(() => readStrictV2DeadOwnerUncertainty(db, 'root')).toThrow();
    } finally {
      await context.cleanup();
    }
  });

  it('rejects a call journal entry with its receipt removed', async () => {
    const context = await fixture('success');
    const { db, observed } = context;
    try {
      await context.stop();
      expect(recoverStrictV2DeadOwner(db, observed)).toBe(true);
      db.exec('DROP TRIGGER strict_v2_call_receipts_no_delete');
      db.prepare("DELETE FROM strict_v2_call_receipts WHERE phase = 'success'").run();
      restoreStrictV2Protections(db, ['strict_v2_call_receipts_no_delete']);
      expect(() => readStrictV2DeadOwnerUncertainty(db, 'root')).toThrow('call evidence');
    } finally {
      await context.cleanup();
    }
  });

  it('rejects a missing dispatch and its journal evidence instead of reporting a clean orphan', async () => {
    const context = await fixture();
    const { db, observed } = context;
    try {
      await context.stop();
      expect(recoverStrictV2DeadOwner(db, observed)).toBe(true);
      db.pragma('foreign_keys = OFF');
      db.exec(`
        DROP TRIGGER strict_v2_call_receipts_no_delete;
        DROP TRIGGER strict_v2_operation_receipts_no_delete;
        DROP TRIGGER strict_v2_journal_no_delete;
        DELETE FROM strict_v2_call_receipts WHERE phase = 'dispatch';
        DELETE FROM strict_v2_operation_receipts WHERE kind = 'call_dispatch';
        DELETE FROM strict_v2_journal WHERE operation_type = 'call_dispatch';
      `);
      restoreStrictV2Protections(db, [
        'strict_v2_call_receipts_no_delete',
        'strict_v2_operation_receipts_no_delete',
        'strict_v2_journal_no_delete',
      ]);
      const row = db.prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints').get() as {
        checkpoint_bytes: Buffer;
      };
      const checkpoint = JSON.parse(row.checkpoint_bytes.toString());
      checkpoint.revision--;
      checkpoint.openTurn.actors[0].progress = { state: 'pending' };
      db.prepare(
        'UPDATE strict_v2_checkpoints SET child_revision = ?, checkpoint_bytes = ?, checkpoint_sha256 = ?',
      ).run(
        checkpoint.revision,
        Buffer.from(canonicalJson(checkpoint)),
        canonicalJsonSha256(checkpoint),
      );
      expect(() => readStrictV2DeadOwnerUncertainty(db, 'root')).toThrow(
        'Incomplete strict v2 recovery journal',
      );
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
    } finally {
      await context.cleanup();
    }
  });

  it('fences a draining owner and rejects a competing stale observation', async () => {
    const context = await fixture();
    const { db } = context;
    try {
      db.exec("UPDATE strict_v2_attempts SET state = 'draining'");
      const observed = observeStrictV2DeadOwner(db, 'root');
      if (!observed) throw new Error('Missing draining observation');
      const competitor = new Database(context.path);
      try {
        prepareStrictV2Writer(competitor);
        await context.stop();
        expect(recoverStrictV2DeadOwner(db, observed)).toBe(true);
        expect(recoverStrictV2DeadOwner(competitor, observed)).toBe(false);
        expect(
          db
            .prepare(
              "SELECT count(*) AS count FROM strict_v2_journal WHERE operation_type = 'drain'",
            )
            .get(),
        ).toEqual({ count: 1 });
      } finally {
        competitor.close();
      }
    } finally {
      await context.cleanup();
    }
  });

  it('serializes competing recovery processes without releasing the reservation', async () => {
    const context = await fixture();
    const competitors: ReturnType<typeof spawn>[] = [];
    try {
      const before = evidence(context.db, preservedTables);
      await context.stop();
      for (let index = 0; index < 2; index++) {
        const competitor = spawn(process.execPath, [
          viteNodePath,
          workerPath,
          context.path,
          'recover',
        ]);
        competitors.push(competitor);
      }
      await Promise.all(
        competitors.map(async (competitor) => {
          if (!competitor.stdout) throw new Error('Missing competitor stdout');
          const [chunk] = await once(competitor.stdout, 'data');
          expect(String(chunk)).toContain('ready');
        }),
      );
      const results = competitors.map(async (competitor) => {
        if (!competitor.stdout || !competitor.stdin) throw new Error('Missing competitor pipes');
        const output = once(competitor.stdout, 'data');
        const exit = once(competitor, 'exit');
        competitor.stdin.write('go\n');
        const [chunk] = await output;
        const [code] = await exit;
        expect(code).toBe(0);
        return JSON.parse(String(chunk)) as { recovered: boolean };
      });
      expect((await Promise.all(results)).map((result) => result.recovered).sort()).toEqual([
        false,
        true,
      ]);
      expect(evidence(context.db, preservedTables)).toBe(before);
      expect(context.db.prepare('SELECT state FROM strict_v2_attempts').get()).toEqual({
        state: 'orphaned',
      });
      expect(
        context.db
          .prepare("SELECT count(*) AS count FROM strict_v2_journal WHERE operation_type = 'drain'")
          .get(),
      ).toEqual({ count: 1 });
      expect(readStrictV2DeadOwnerUncertainty(context.db, 'root')).toEqual([
        { childId: 'child', turnOrdinal: 1, actorIndex: 0, callId: 'call', source: 'dispatch' },
      ]);
    } finally {
      for (const competitor of competitors) {
        if (competitor.exitCode === null && competitor.signalCode === null)
          competitor.kill('SIGKILL');
      }
      await context.cleanup();
    }
  });

  it('rejects worker writes after the attempt is fenced', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid);
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      db.exec("UPDATE strict_v2_attempts SET state = 'orphaned', ended_at = 'later'");
      expect(() =>
        strictV2Write(db, () =>
          appendStrictV2Event(
            db,
            {
              rootId: 'root',
              generation: 1,
              workerPid: process.pid,
              processIdentity: 'test-process',
              handshakeNonceId: 'nonce',
              operationId: 'after-fence',
              kind: 'drain',
              arguments: { state: 'drained' },
              createdAt: 'later',
            },
            null,
          ),
        ),
      ).toThrow('lease unavailable');
    } finally {
      db.close();
    }
  });
});
