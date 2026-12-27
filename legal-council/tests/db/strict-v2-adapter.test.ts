import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { strictV2Encode, strictV2Decode } from '../../src/types/strict-v2-canonical.js';
import { applyMigrations } from '../../src/db/migrations.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { appendStrictV2Event } from '../../src/db/strict-v2-journal.js';
import { decodeCanonicalBlob } from '../../src/db/strict-v2-canonical.js';
import { adaptStrictV2RawHistory } from '../../src/db/strict-v2-adapter.js';
import { collectStrictV2RawHistory } from '../../src/db/strict-v2-history.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import type { StrictV2History, StrictV2JournalEntry } from '../../src/types/strict-v2-history.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';

// ── Test helpers ────────────────────────────────────────────────────────────

const BINDING = {
  engineRevision: 'strict-worker-v1',
  pricingVersion: 'token-v1',
  credentialScope: 'account:1',
} as const;

function canonBlob(value: unknown): { json: string; sha256: string } {
  return strictV2Encode(value);
}

function openTestDb(): Database.Database {
  const db = new Database(':memory:');
  prepareStrictV2Writer(db);
  applyMigrations(db);
  db.exec(`
    INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
      VALUES ('case', 'civil', 'attore', '2025-01-01');
    INSERT INTO runs (id, case_id, parent_run_id, status)
      VALUES ('root', 'case', NULL, 'running'), ('child', 'case', 'root', 'running');
  `);
  const snapJson = JSON.stringify({
    protocol: 2,
    origin: 'strict-initial-launch',
    engineRevision: 'strict-worker-v1',
    pricing: { version: 'token-v1', inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
    run: {
      version: 1,
      engineRevision: 'strict-worker-v1',
      root: {
        id: 'root',
        case_id: 'case',
        procedure_id: 'p',
        procedure_version: 1,
        n_runs: 1,
        name: '',
        cost_estimate_usd: 1,
        cost_cap_usd: 2,
        status: 'running',
        started_at: 'now',
        completed_at: null,
        total_spend_usd: 0,
      },
      children: [
        {
          id: 'child',
          case_id: 'case',
          procedure_id: 'p',
          procedure_version: 1,
          n_runs: 1,
          name: '',
          cost_estimate_usd: 1,
          cost_cap_usd: 2,
          status: 'running',
          started_at: 'now',
          completed_at: null,
          total_spend_usd: 0,
        },
      ],
      procedure: { id: 'p', version: 1, label_it: 'test', roles: [], phases: [], outcome: {} },
      dossier: { id: 'd', case_id: 'case', facts: '', issues: '', timeline: '', finalized: true },
      provider: {
        provider: 'openai',
        baseUrl: 'https://example.test/v1',
        model: 'm',
        maxTokens: 100,
        maxTokensField: 'max_tokens',
        temperature: null,
        stream: false,
        streamUsage: false,
        timeoutMs: 1000,
        extraBody: {},
        credentialScope: 'account:1',
      },
      pricing: { version: 'token-v1', inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
    },
  });
  const snap = strictV2Encode(JSON.parse(snapJson));
  db.prepare(
    `INSERT INTO strict_v2_roots VALUES ('root', 2, 'engine', 'strict_initial_launch', ?, ?, 10, 0, 1)`,
  ).run(Buffer.from(snap.json), snap.sha256);
  db.prepare(
    `INSERT INTO strict_v2_attempts VALUES ('root', 1, ?, 'boot:99', 'nonce', 'active', 'now', NULL)`,
  ).run(process.pid);
  // Checkpoint with a simple revision count
  const cpJson = JSON.stringify({ revision: 5 });
  const cp = strictV2Encode(JSON.parse(cpJson));
  db.prepare(`INSERT INTO strict_v2_checkpoints VALUES ('root', 'child', 0, ?, ?)`).run(
    Buffer.from(cp.json),
    cp.sha256,
  );
  return db;
}

// ── Test suite ──────────────────────────────────────────────────────────────

describe('strict-v2-adapter (diagnostic projection)', () => {
  describe('synthetic projection shapes', () => {
    it('refuses unsupported root statuses instead of treating them as running', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        for (const status of ['pending', 'completed', 'stopped', 'stopped_at_cap']) {
          db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, 'root');
          expect(() => adaptStrictV2RawHistory(db, 'root')).toThrow(/root status/);
        }
      } finally {
        db.close();
      }
    });

    it('refuses failure receipts rather than projecting them as committed successes', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        const receipt = strictV2Encode({ error: 'uncertain' });
        db.prepare(
          `INSERT INTO strict_v2_call_receipts VALUES
          ('another-call', 'failure', 'op-1', 'root', 1, 'child', 1, 0, ?, ?)`,
        ).run(Buffer.from(receipt.json), receipt.sha256);
        expect(() => adaptStrictV2RawHistory(db, 'root')).toThrow(/failure/);
      } finally {
        db.close();
      }
    });

    it('adapts raw history into a typed StrictV2History', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        const history = adaptStrictV2RawHistory(db, 'root');

        expect(history).toHaveProperty('snapshot');
        expect(history).toHaveProperty('journal');
        expect(history.journal.length).toBe(5);
        expect(history).toHaveProperty('operationReceipts');
        expect(history.operationReceipts.length).toBe(5);
        expect(history).toHaveProperty('children');
        expect(history.children).toHaveLength(1);
        expect(history).toHaveProperty('attempts');
        expect(history).toHaveProperty('calls');
        expect(history).toHaveProperty('costs');
        expect(history).toHaveProperty('transcripts');
        expect(history).toHaveProperty('outcomes');
      } finally {
        db.close();
      }
    });

    it('produces a journal with a proper previousSha256 chain', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        const history = adaptStrictV2RawHistory(db, 'root');

        expect(history.journal.length).toBeGreaterThan(0);

        // First entry has null previousSha256
        const firstEntry = strictV2Decode(history.journal[0]) as StrictV2JournalEntry;
        expect(firstEntry.previousSha256).toBeNull();

        // Subsequent entries reference the previous hash
        for (let i = 1; i < history.journal.length; i++) {
          const entry = strictV2Decode(history.journal[i]) as StrictV2JournalEntry;
          expect(entry.previousSha256).toBe(history.journal[i - 1].sha256);
        }
      } finally {
        db.close();
      }
    });

    it('maps worker-schema event fields to canonical names', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        const history = adaptStrictV2RawHistory(db, 'root');

        const launch = strictV2Decode(history.journal[0]) as StrictV2JournalEntry;
        expect(launch.event.type).toBe('launch');
        const le = launch.event as Extract<typeof launch.event, { type: 'launch' }>;
        expect(le.ownerPid).toBe(process.pid);
        expect(le.processIdentity).toBe('boot:99');

        const drain = strictV2Decode(history.journal[4]) as StrictV2JournalEntry;
        expect(drain.event.type).toBe('drain');
        const de = drain.event as Extract<typeof drain.event, { type: 'drain' }>;
        expect(de.ownerPid).toBe(99);
        expect(de.processIdentity).toBe('boot:99');
        expect(de.state).toBe('drained');

        const dispatch = strictV2Decode(history.journal[1]) as StrictV2JournalEntry;
        expect(dispatch.event.type).toBe('dispatch');
        const de2 = dispatch.event as Extract<typeof dispatch.event, { type: 'dispatch' }>;
        expect(de2.childId).toBe('child');
        expect(de2.actorIndex).toBe(0);
        expect(de2.callId).toBe('call');
      } finally {
        db.close();
      }
    });

    it('produces a typed projection with the expected shapes', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        db.exec(`UPDATE runs SET status = 'errored' WHERE id = 'root'`);
        const history = adaptStrictV2RawHistory(db, 'root');

        // Journal structure
        expect(history.journal).toHaveLength(5);
        for (const j of history.journal) {
          expect(j.sha256).toMatch(/^[a-f0-9]{64}$/);
          const entry = JSON.parse(j.json);
          expect(entry).toHaveProperty('version', 2);
          expect(entry).toHaveProperty('rootId', 'root');
          expect(entry).toHaveProperty('operationId');
          expect(entry).toHaveProperty('previousSha256');
          expect(entry).toHaveProperty('event');
        }

        // SHA chain
        for (let i = 1; i < history.journal.length; i++) {
          const entry = JSON.parse(history.journal[i].json) as { previousSha256: string | null };
          expect(entry.previousSha256).toBe(history.journal[i - 1].sha256);
        }

        // Checkpoints
        expect(history.children).toHaveLength(1);
        expect(history.children[0]).toMatchObject({ childId: 'child', parentId: 'root' });
        expect(history.children[0].checkpoint.sha256).toMatch(/^[a-f0-9]{64}$/);

        // Attempts
        expect(history.attempts).toHaveLength(1);
        expect(history.attempts[0]).toMatchObject({ rootId: 'root', generation: 1 });

        // Calls (deduplicated by call_id)
        expect(history.calls).toHaveLength(1);
        expect(history.calls[0].callId).toBe('call');
        expect(history.calls[0].state).toBe('committed');

        // Costs & transcripts from non-strict tables
        expect(history.costs).toHaveLength(1);
        expect(history.costs[0].costUsd).toBe(0.000001);
        expect(history.transcripts).toHaveLength(1);
        expect(history.outcomes).toHaveLength(1);
        expect(history.outcomes[0].normalized_outcome).toBe('errored');

        expect(history.root).toMatchObject({
          id: 'root',
          status: 'errored',
          revision: 5,
        });
      } finally {
        db.close();
      }
    });
  });

  describe('canonical BLOB decoding', () => {
    it('rejects a UTF-8 BOM even when the hash matches the BOM-prefixed bytes', async () => {
      const { createHash } = await import('node:crypto');
      const bytes = Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from('{"type":"error"}'),
      ]);
      const hash = createHash('sha256').update(bytes).digest('hex');
      expect(() => decodeCanonicalBlob(bytes, hash)).toThrow();
    });
  });

  describe('checksum verification', () => {
    it('rejects a journal row with wrong arguments_sha256', () => {
      const db = openTestDb();
      try {
        const event = strictV2Encode({ type: 'error' });
        db.prepare(
          `INSERT INTO strict_v2_journal (root_id, root_revision, protocol_version, operation_id,
          operation_type, generation, arguments_bytes, arguments_sha256, created_at)
          VALUES ('root', 1, 2, 'op-bad', 'error', 1, ?, '${'ff'.repeat(32)}', 'now')`,
        ).run(Buffer.from(event.json));
        db.prepare(
          `INSERT INTO strict_v2_operation_receipts (operation_id, root_id, generation, kind,
          arguments_bytes, arguments_sha256, result_bytes, result_sha256)
          VALUES ('op-bad', 'root', 1, 'error', ?, ?, x'7b2274797065223a317d', ?)`,
        ).run(Buffer.from(event.json), 'a'.repeat(64), 'a'.repeat(64));

        expect(() => adaptStrictV2RawHistory(db, 'root')).toThrow(/checksum|decode/i);
      } finally {
        db.close();
      }
    });

    it('rejects a snapshot with a checksum mismatch', () => {
      const db = new Database(':memory:');
      prepareStrictV2Writer(db);
      applyMigrations(db);
      // Insert base tables first (FK chain: cases → runs → strict_v2_roots → strict_v2_attempts/locks)
      db.exec(`
        INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
          VALUES ('case', 'civil', 'attore', '2025-01-01');
        INSERT INTO runs (id, case_id, parent_run_id, status)
          VALUES ('root', 'case', NULL, 'running');
      `);
      // Insert snapshot with a SHA-256 that does NOT match the BLOB content
      const goodSnap = strictV2Encode({
        protocol: 2,
        origin: 'strict-initial-launch',
        engineRevision: 'strict-worker-v1',
        pricing: { version: 'token-v1', inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
        run: {} as never,
      });
      const badSha = 'b'.repeat(64);
      db.prepare(
        `INSERT INTO strict_v2_roots VALUES ('root', 2, 'engine', 'strict_initial_launch', ?, ?, 10, 0, 1)`,
      ).run(Buffer.from(goodSnap.json), badSha);
      db.prepare(
        `
        INSERT INTO strict_v2_attempts (root_id, generation, worker_pid, process_identity, handshake_nonce_id, state, started_at, ended_at)
          VALUES ('root', 1, 1, 'worker', 'nonce', 'active', 'now', NULL);
      `,
      ).run();
      // Insert an empty journal so the adapter doesn't fail with "empty journal"
      const startEvent = strictV2Encode({
        type: 'launch',
        snapshotSha256: goodSnap.sha256,
        ownerPid: 1,
        processIdentity: 'worker',
      });
      db.prepare(
        `INSERT INTO strict_v2_journal (root_id, root_revision, protocol_version, operation_id,
        operation_type, generation, arguments_bytes, arguments_sha256, created_at)
        VALUES ('root', 1, 2, 'op-start', 'launch', 1, ?, ?, 'now')`,
      ).run(Buffer.from(startEvent.json), startEvent.sha256);
      db.prepare(
        `INSERT INTO strict_v2_operation_receipts (operation_id, root_id, generation, kind,
        arguments_bytes, arguments_sha256, result_bytes, result_sha256)
        VALUES ('op-start', 'root', 1, 'launch', ?, ?, x'7b7d', ?)`,
      ).run(Buffer.from(startEvent.json), startEvent.sha256, strictV2Encode({}).sha256);

      expect(() => adaptStrictV2RawHistory(db, 'root')).toThrow(/checksum|decode|invalid|JSON/i);
      db.close();
    });
  });

  describe('persisted receipt checksums', () => {
    it('rejects a differently rehashed operation argument and a mismatched operation kind', () => {
      for (const field of ['arguments', 'kind']) {
        const db = openTestDb();
        try {
          buildMinimalHistory(db);
          db.exec('DROP TRIGGER strict_v2_operation_receipts_no_update');
          if (field === 'arguments') {
            const forged = strictV2Encode({ type: 'launch', changed: true });
            db.prepare(
              `UPDATE strict_v2_operation_receipts SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = 'op-1'`,
            ).run(Buffer.from(forged.json), forged.sha256);
          } else {
            db.prepare(
              `UPDATE strict_v2_operation_receipts SET kind = 'other' WHERE operation_id = 'op-1'`,
            ).run();
          }
          expect(() => adaptStrictV2RawHistory(db, 'root')).toThrow(/operation\/journal conflict/);
        } finally {
          db.close();
        }
      }
    });
    it.each(['arguments_sha256', 'result_sha256'])('rejects corrupt operation %s', (column) => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        db.exec('DROP TRIGGER strict_v2_operation_receipts_no_update');
        db.prepare(
          `UPDATE strict_v2_operation_receipts SET ${column} = ? WHERE operation_id = 'op-1'`,
        ).run('f'.repeat(64));
        expect(() => adaptStrictV2RawHistory(db, 'root')).toThrow(/decode/i);
      } finally {
        db.close();
      }
    });

    it('rejects a corrupt dispatch receipt even when success is present', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        const receipt = canonBlob({ phase: 'dispatch', call_id: 'call' });
        db.prepare(
          `INSERT INTO strict_v2_call_receipts
          (call_id, phase, operation_id, root_id, generation, child_id, turn_ordinal, actor_index, receipt_bytes, receipt_sha256)
          VALUES ('call', 'dispatch', 'op-2', 'root', 1, 'child', 1, 0, ?, ?)`,
        ).run(Buffer.from(receipt.json), 'f'.repeat(64));
        expect(() => adaptStrictV2RawHistory(db, 'root')).toThrow(/decode/i);
      } finally {
        db.close();
      }
    });
  });

  describe('incomplete/uncertain rejection', () => {
    it('rejects empty journal', () => {
      const db = openTestDb();
      try {
        expect(() => adaptStrictV2RawHistory(db, 'root')).toThrow(/empty strict_v2_journal/i);
      } finally {
        db.close();
      }
    });

    it('rejects success event missing result', () => {
      const db = openTestDb();
      try {
        const event = strictV2Encode({
          type: 'success',
          child_id: 'child',
          pre_child_revision: 3,
          actor_index: 0,
          call_id: 'call',
          cost: {
            id: 'call',
            runId: 'child',
            timestamp: 'now',
            provider: 'openai',
            model: 'm',
            inputTokens: 1,
            outputTokens: 0,
            costUsd: 0.000001,
          },
        });
        const cpRow = db
          .prepare(
            'SELECT checkpoint_sha256 FROM strict_v2_checkpoints WHERE root_id = ? AND child_id = ?',
          )
          .get('root', 'child') as { checkpoint_sha256: string };
        db.prepare(
          `INSERT INTO strict_v2_journal (root_id, root_revision, protocol_version, operation_id,
          operation_type, generation, child_id, pre_child_revision, post_child_revision,
          arguments_bytes, arguments_sha256, checkpoint_sha256, created_at)
          VALUES ('root', 4, 2, 'op-no-result', 'success', 1, 'child', 3, 4, ?, ?, ?, 'now')`,
        ).run(Buffer.from(event.json), event.sha256, cpRow.checkpoint_sha256);
        db.prepare(
          `INSERT INTO strict_v2_operation_receipts (operation_id, root_id, generation, kind,
          arguments_bytes, arguments_sha256, result_bytes, result_sha256)
          VALUES ('op-no-result', 'root', 1, 'call_success', ?, ?, x'7b2274797065223a317d', ?)`,
        ).run(Buffer.from(event.json), event.sha256, 'a'.repeat(64));

        expect(() => adaptStrictV2RawHistory(db, 'root')).toThrow(/result|incomplete/i);
      } finally {
        db.close();
      }
    });

    it('rejects unknown event type', () => {
      const db = openTestDb();
      try {
        const event = strictV2Encode({ type: 'unknown_op' });
        db.prepare(
          `INSERT INTO strict_v2_journal (root_id, root_revision, protocol_version, operation_id,
          operation_type, generation, arguments_bytes, arguments_sha256, created_at)
          VALUES ('root', 1, 2, 'op-unknown', 'unknown_op', 1, ?, ?, 'now')`,
        ).run(Buffer.from(event.json), event.sha256);
        db.prepare(
          `INSERT INTO strict_v2_operation_receipts (operation_id, root_id, generation, kind,
          arguments_bytes, arguments_sha256, result_bytes, result_sha256)
          VALUES ('op-unknown', 'root', 1, 'unknown_op', ?, ?, x'7b2274797065223a317d', ?)`,
        ).run(Buffer.from(event.json), event.sha256, 'a'.repeat(64));

        expect(() => adaptStrictV2RawHistory(db, 'root')).toThrow(/unrecognised|incomplete/i);
      } finally {
        db.close();
      }
    });
  });

  describe('adversarial corruption', () => {
    it('rejects a tampered BLOB', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        // Insert a journal row where the SHA-256 doesn't match the BLOB
        const goodBlob = strictV2Encode({ type: 'error' });
        db.prepare(
          `INSERT INTO strict_v2_journal (root_id, root_revision, protocol_version, operation_id,
          operation_type, generation, arguments_bytes, arguments_sha256, created_at)
          VALUES ('root', 100, 2, 'op-corrupt', 'error', 1, ?, '${'ff'.repeat(32)}', 'now')`,
        ).run(Buffer.from(goodBlob.json));
        db.prepare(
          `INSERT INTO strict_v2_operation_receipts (operation_id, root_id, generation, kind,
          arguments_bytes, arguments_sha256, result_bytes, result_sha256)
          VALUES ('op-corrupt', 'root', 1, 'error', ?, ?, x'7b2274797065223a317d', ?)`,
        ).run(Buffer.from(goodBlob.json), 'a'.repeat(64), 'b'.repeat(64));

        expect(() => adaptStrictV2RawHistory(db, 'root')).toThrow(/checksum|decode/i);
      } finally {
        db.close();
      }
    });

    it('rejects a forged journal entry with wrong checksum', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        // Insert a journal entry where the SHA-256 doesn't match the BLOB content
        const goodBlob = strictV2Encode({ type: 'error' });
        db.prepare(
          `INSERT INTO strict_v2_journal (root_id, root_revision, protocol_version, operation_id,
          operation_type, generation, arguments_bytes, arguments_sha256, created_at)
          VALUES ('root', 100, 2, 'op-forged', 'error', 1, ?, '${'ff'.repeat(32)}', 'now')`,
        ).run(Buffer.from(goodBlob.json));
        db.prepare(
          `INSERT INTO strict_v2_operation_receipts (operation_id, root_id, generation, kind,
          arguments_bytes, arguments_sha256, result_bytes, result_sha256)
          VALUES ('op-forged', 'root', 1, 'error', ?, ?, x'7b2274797065223a317d', ?)`,
        ).run(Buffer.from(goodBlob.json), 'a'.repeat(64), 'b'.repeat(64));

        expect(() => adaptStrictV2RawHistory(db, 'root')).toThrow(/checksum|decode/i);
      } finally {
        db.close();
      }
    });

    it('includes a ghost-child journal entry in the diagnostic projection', () => {
      // Exercise collection of a foreign child, not validation of an accepted baseline.
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        // Insert a child run and checkpoint for ghost-child, then a success event
        db.exec(
          `INSERT INTO runs (id, case_id, parent_run_id) VALUES ('ghost-child', 'case', 'root')`,
        );
        const ghostSnap = strictV2Encode({ revision: 0 });
        db.prepare(
          `INSERT INTO strict_v2_checkpoints (root_id, child_id, child_revision, checkpoint_bytes, checkpoint_sha256)
          VALUES ('root', 'ghost-child', 0, ?, ?)`,
        ).run(Buffer.from(ghostSnap.json), ghostSnap.sha256);
        const event = strictV2Encode({
          type: 'success',
          child_id: 'ghost-child',
          pre_child_revision: 0,
          actor_index: 0,
          call_id: 'call',
          result: { content: 'answer', actType: 'written', isAiGenerated: true },
          cost: {
            id: 'call',
            runId: 'ghost',
            timestamp: 'now',
            provider: 'openai',
            model: 'm',
            inputTokens: 1,
            outputTokens: 0,
            costUsd: 0.000001,
          },
        });
        const cpRow = db
          .prepare(
            'SELECT checkpoint_sha256 FROM strict_v2_checkpoints WHERE root_id = ? AND child_id = ?',
          )
          .get('root', 'ghost-child') as { checkpoint_sha256: string };
        db.prepare(
          `INSERT INTO strict_v2_journal (root_id, root_revision, protocol_version, operation_id,
          operation_type, generation, child_id, pre_child_revision, post_child_revision,
          arguments_bytes, arguments_sha256, checkpoint_sha256, created_at)
          VALUES ('root', 100, 2, 'op-ghost', 'success', 1, 'ghost-child', 0, 1, ?, ?, ?, 'now')`,
        ).run(Buffer.from(event.json), event.sha256, cpRow.checkpoint_sha256);
        db.prepare(
          `INSERT INTO strict_v2_operation_receipts (operation_id, root_id, generation, kind,
          arguments_bytes, arguments_sha256, result_bytes, result_sha256)
          VALUES ('op-ghost', 'root', 1, 'success', ?, ?, x'7b2274797065223a317d', ?)`,
        ).run(Buffer.from(event.json), event.sha256, strictV2Encode({ type: 1 }).sha256);

        const history = adaptStrictV2RawHistory(db, 'root');
        // The adapter should have included this entry in its output
        const ghostEntry = history.journal.find(
          (e) => (strictV2Decode(e) as StrictV2JournalEntry).operationId === 'op-ghost',
        );
        expect(ghostEntry).toBeDefined();
        // This synthetic baseline is already invalid; inclusion here does not prove rejection
        // of the injected event. An accepted persisted baseline is still needed for that test.
      } finally {
        db.close();
      }
    });
  });

  describe('worker journal envelopes', () => {
    it('reads launch and drain identity from real journal envelopes and rejects conflicts', () => {
      const db = openTestDb();
      try {
        const event = (kind: string, args: unknown) => ({
          rootId: 'root',
          generation: 1,
          workerPid: process.pid,
          processIdentity: 'boot:99',
          handshakeNonceId: 'nonce',
          operationId: `real-${kind}`,
          kind,
          arguments: args,
          createdAt: 'now',
        });
        strictV2Write(db, () => {
          appendStrictV2Event(db, event('launch', { snapshotSha256: 'a'.repeat(64) }), null);
          appendStrictV2Event(db, event('drain', { state: 'drained' }), null);
        });
        const history = adaptStrictV2RawHistory(db, 'root');
        const events = history.journal.map(
          (j) => (strictV2Decode(j) as StrictV2JournalEntry).event,
        );
        expect(events[0]).toMatchObject({
          type: 'launch',
          ownerPid: process.pid,
          processIdentity: 'boot:99',
        });
        expect(events[1]).toMatchObject({
          type: 'drain',
          ownerPid: process.pid,
          processIdentity: 'boot:99',
        });
        const row = db
          .prepare(
            "SELECT arguments_bytes FROM strict_v2_journal WHERE operation_id = 'real-drain'",
          )
          .get() as { arguments_bytes: Buffer };
        const envelope = JSON.parse(row.arguments_bytes.toString()) as {
          arguments: Record<string, unknown>;
        };
        envelope.arguments.worker_pid = process.pid + 1;
        const forged = strictV2Encode(envelope);
        db.exec(
          'DROP TRIGGER strict_v2_journal_no_update; DROP TRIGGER strict_v2_operation_receipts_no_update',
        );
        for (const table of ['strict_v2_journal', 'strict_v2_operation_receipts'])
          db.prepare(
            `UPDATE ${table} SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = 'real-drain'`,
          ).run(Buffer.from(forged.json), forged.sha256);
        expect(() => adaptStrictV2RawHistory(db, 'root')).toThrow(/worker PID conflict/);
      } finally {
        db.close();
      }
    });

    it('rejects a missing historical checkpoint hash instead of substituting the current checkpoint', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        // Model a corrupted row that bypassed SQLite's normal CHECK constraint.
        db.exec('DROP TRIGGER strict_v2_journal_no_update; PRAGMA ignore_check_constraints = ON');
        db.prepare(
          "UPDATE strict_v2_journal SET checkpoint_sha256 = NULL WHERE operation_id = 'op-2'",
        ).run();
        db.pragma('ignore_check_constraints = OFF');
        expect(() => adaptStrictV2RawHistory(db, 'root')).toThrow(
          /missing historical checkpoint hash/,
        );
      } finally {
        db.close();
      }
    });
    it('reads nested operation arguments and maps checkpoint to retire', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        db.exec(
          'DROP TRIGGER strict_v2_journal_no_update; DROP TRIGGER strict_v2_operation_receipts_no_update',
        );
        const update = db.prepare(
          'UPDATE strict_v2_journal SET operation_type = ?, arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = ?',
        );
        const updateReceipt = db.prepare(
          'UPDATE strict_v2_operation_receipts SET kind = ?, arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = ?',
        );
        const entries = [
          ['op-2', 'dispatch', { actorIndex: 0, callId: 'call' }],
          [
            'op-3',
            'success',
            {
              actorIndex: 0,
              callId: 'call',
              result: { content: 'answer', actType: 'written', isAiGenerated: true },
              cost: {
                id: 'call',
                runId: 'child',
                timestamp: 'now',
                provider: 'openai',
                model: 'm',
                inputTokens: 1,
                outputTokens: 0,
                costUsd: 0.000001,
              },
            },
          ],
          ['op-4', 'checkpoint', {}],
        ] as const;
        for (const [id, kind, args] of entries) {
          const encoded = strictV2Encode({ kind, arguments: args });
          update.run(kind, Buffer.from(encoded.json), encoded.sha256, id);
          updateReceipt.run(kind, Buffer.from(encoded.json), encoded.sha256, id);
        }
        const history = adaptStrictV2RawHistory(db, 'root');
        const events = history.journal.map(
          (j) => (strictV2Decode(j) as StrictV2JournalEntry).event,
        );
        expect(events[1]).toMatchObject({ type: 'dispatch', actorIndex: 0, callId: 'call' });
        expect(events[2]).toMatchObject({
          type: 'success',
          actorIndex: 0,
          callId: 'call',
          result: { content: 'answer' },
        });
        expect(events[3].type).toBe('retire');
      } finally {
        db.close();
      }
    });
  });

  describe('persisted revision and attempt state', () => {
    it('refuses a draining attempt instead of projecting it as active', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        db.exec('DROP TRIGGER strict_v2_attempt_identity_immutable');
        db.prepare(
          "UPDATE strict_v2_attempts SET state = 'draining', ended_at = NULL WHERE root_id = 'root'",
        ).run();
        expect(() => adaptStrictV2RawHistory(db, 'root')).toThrow(/draining/);
      } finally {
        db.close();
      }
    });

    it.each([4, 6])(
      'preserves root revision %i instead of inventing the journal length',
      (revision) => {
        const db = openTestDb();
        try {
          buildMinimalHistory(db);
          db.prepare('UPDATE strict_v2_roots SET root_revision = ? WHERE root_id = ?').run(
            revision,
            'root',
          );
          expect(adaptStrictV2RawHistory(db, 'root').root.revision).toBe(revision);
        } finally {
          db.close();
        }
      },
    );

    it('preserves an orphaned attempt', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        // Build the fixture directly in the legal transition order, rather than changing a drained attempt.
        db.exec('DROP TRIGGER strict_v2_attempt_identity_immutable');
        db.prepare("UPDATE strict_v2_attempts SET state = 'orphaned' WHERE root_id = 'root'").run();
        expect(adaptStrictV2RawHistory(db, 'root').attempts[0].state).toBe('orphaned');
      } finally {
        db.close();
      }
    });
  });

  describe('root validation', () => {
    it('rejects empty rootId', () => {
      const db = openTestDb();
      try {
        expect(() => adaptStrictV2RawHistory(db, '')).toThrow(/Invalid strict v2 root/i);
      } finally {
        db.close();
      }
    });

    it('rejects rootId too long', () => {
      const db = openTestDb();
      try {
        expect(() => adaptStrictV2RawHistory(db, 'a'.repeat(513))).toThrow(
          /Invalid strict v2 root/i,
        );
      } finally {
        db.close();
      }
    });
  });

  describe('size ceiling awareness', () => {
    it('passes raw sizes through without truncation', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        const history = adaptStrictV2RawHistory(db, 'root');

        expect(history.costs).toHaveLength(1);
        expect(history.costs[0].costUsd).toBe(0.000001);
        expect(history.costs[0].inputTokens).toBe(1);
        expect(history.costs[0].outputTokens).toBe(0);
      } finally {
        db.close();
      }
    });
  });

  describe('event completeness', () => {
    it('rejects a success event missing cost', () => {
      const db = openTestDb();
      try {
        const event = strictV2Encode({
          type: 'success',
          child_id: 'child',
          pre_child_revision: 3,
          actor_index: 0,
          call_id: 'call',
          result: { content: 'answer', actType: 'written', isAiGenerated: true },
        });
        const cpRow = db
          .prepare(
            'SELECT checkpoint_sha256 FROM strict_v2_checkpoints WHERE root_id = ? AND child_id = ?',
          )
          .get('root', 'child') as { checkpoint_sha256: string };
        db.prepare(
          `INSERT INTO strict_v2_journal (root_id, root_revision, protocol_version, operation_id,
          operation_type, generation, child_id, pre_child_revision, post_child_revision,
          arguments_bytes, arguments_sha256, checkpoint_sha256, created_at)
          VALUES ('root', 4, 2, 'op-no-cost', 'success', 1, 'child', 3, 4, ?, ?, ?, 'now')`,
        ).run(Buffer.from(event.json), event.sha256, cpRow.checkpoint_sha256);
        db.prepare(
          `INSERT INTO strict_v2_operation_receipts (operation_id, root_id, generation, kind,
          arguments_bytes, arguments_sha256, result_bytes, result_sha256)
          VALUES ('op-no-cost', 'root', 1, 'call_success', ?, ?, x'7b2274797065223a317d', ?)`,
        ).run(Buffer.from(event.json), event.sha256, 'a'.repeat(64));

        expect(() => adaptStrictV2RawHistory(db, 'root')).toThrow(/cost|incomplete/i);
      } finally {
        db.close();
      }
    });
  });

  describe('full adapter → replay validator pipeline', () => {
    it('rejects the incomplete synthetic fixture rather than claiming end-to-end replay', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        db.exec(`UPDATE runs SET status = 'errored' WHERE id = 'root'`);
        const history = adaptStrictV2RawHistory(db, 'root');
        expect(validateStrictV2History(history, BINDING).ok).toBe(false);
      } finally {
        db.close();
      }
    });
  });

  describe('generation and identity bindings', () => {
    it('propagates generation=1 through all journal entries', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        const history = adaptStrictV2RawHistory(db, 'root');
        for (const entry of history.journal) {
          const e = strictV2Decode(entry) as StrictV2JournalEntry;
          expect(e.generation).toBe(1);
          expect(e.rootId).toBe('root');
        }
      } finally {
        db.close();
      }
    });

    it('maps drain ownerPid and processIdentity from worker schema', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        const history = adaptStrictV2RawHistory(db, 'root');
        const drainEntry = history.journal[4]; // op-5 is drain
        const e = strictV2Decode(drainEntry) as StrictV2JournalEntry;
        expect(e.event.type).toBe('drain');
        const de = e.event as Extract<typeof e.event, { type: 'drain' }>;
        expect(de.ownerPid).toBe(99);
        expect(de.processIdentity).toBe('boot:99');
      } finally {
        db.close();
      }
    });

    it('maps launch ownerPid and processIdentity from worker schema', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        const history = adaptStrictV2RawHistory(db, 'root');
        const launchEntry = history.journal[0];
        const e = strictV2Decode(launchEntry) as StrictV2JournalEntry;
        expect(e.event.type).toBe('launch');
        const le = e.event as Extract<typeof e.event, { type: 'launch' }>;
        expect(le.ownerPid).toBe(process.pid);
        expect(le.processIdentity).toBe('boot:99');
      } finally {
        db.close();
      }
    });
  });

  describe('cost and publication integrity', () => {
    it.each(['input_tokens', 'output_tokens'])(
      'rejects unknown %s rather than treating it as zero',
      (column) => {
        const db = openTestDb();
        try {
          buildMinimalHistory(db);
          db.prepare(
            `UPDATE cost_events SET input_tokens = 0, output_tokens = 0, cost_usd = 0 WHERE id = 'cost-1'`,
          ).run();
          expect(adaptStrictV2RawHistory(db, 'root').costs[0]).toMatchObject({
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
          });
          db.prepare(`UPDATE cost_events SET ${column} = NULL WHERE id = 'cost-1'`).run();
          expect(() => adaptStrictV2RawHistory(db, 'root')).toThrow(/missing token usage/);
        } finally {
          db.close();
        }
      },
    );

    it('preserves cost fields through the adapter without modification', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        const history = adaptStrictV2RawHistory(db, 'root');
        expect(history.costs).toHaveLength(1);
        const cost = history.costs[0];
        expect(cost.id).toBe('cost-1');
        expect(cost.runId).toBe('child');
        expect(cost.provider).toBe('openai');
        expect(cost.model).toBe('m');
        expect(cost.inputTokens).toBe(1);
        expect(cost.outputTokens).toBe(0);
        expect(cost.costUsd).toBe(0.000001);
      } finally {
        db.close();
      }
    });

    it('preserves transcript content through the adapter', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        const history = adaptStrictV2RawHistory(db, 'root');
        expect(history.transcripts).toHaveLength(1);
        const t = history.transcripts[0];
        expect(t.id).toBe('trans-1');
        expect(t.run_id).toBe('child');
        expect(t.content).toBe('answer');
        expect(t.is_ai_generated).toBe(true);
      } finally {
        db.close();
      }
    });

    it('preserves costs and derives root spend in the diagnostic projection', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        db.exec(`UPDATE runs SET status = 'errored' WHERE id = 'root'`);
        const history = adaptStrictV2RawHistory(db, 'root');
        expect(history.root.spendUsd).toBe(0.000001);
        expect(history.costs).toHaveLength(1);
        expect(history.costs[0].costUsd).toBe(0.000001);
      } finally {
        db.close();
      }
    });
  });

  describe('adversarial replay scenarios using persisted worker history', () => {
    function acceptedHistory(): StrictV2History {
      const { db, input } = strictV2InitialFixture();
      try {
        publishAcceptedActorHistory(db, input);
        const history = adaptStrictV2RawHistory(db, 'root');
        expect(validateStrictV2History(history, BINDING).ok).toBe(true);
        return history;
      } finally {
        db.close();
      }
    }

    function replaceEntry(
      history: StrictV2History,
      index: number,
      entry: StrictV2JournalEntry,
    ): void {
      history.journal[index] = strictV2Encode(entry);
      for (let i = index; i < history.journal.length; i++) {
        const current = strictV2Decode(history.journal[i]) as StrictV2JournalEntry;
        if (i > index) {
          current.previousSha256 = history.journal[i - 1].sha256;
          history.journal[i] = strictV2Encode(current);
        }
        const receipt = history.operationReceipts.find(
          (r) => r.operationId === current.operationId,
        );
        if (!receipt) throw new Error('Missing receipt');
        receipt.journalSha256 = history.journal[i].sha256;
      }
    }

    it('rejects a replay where open is replaced by success', () => {
      const history = acceptedHistory();
      const entries = history.journal.map((j) => strictV2Decode(j) as StrictV2JournalEntry);
      const index = entries.findIndex((e) => e.event.type === 'open');
      const success = entries.find((e) => e.event.type === 'success');
      expect(index).toBeGreaterThan(0);
      if (!success || success.event.type !== 'success') throw new Error('Missing success');
      entries[index].event = success.event;
      replaceEntry(history, index, entries[index]);
      expect(validateStrictV2History(history, BINDING).ok).toBe(false);
    });

    it('rejects a replay where the open checkpoint hash is replaced with zeros', () => {
      const history = acceptedHistory();
      const entries = history.journal.map((j) => strictV2Decode(j) as StrictV2JournalEntry);
      const index = entries.findIndex((e) => e.event.type === 'open');
      expect(index).toBeGreaterThan(0);
      const entry = entries[index];
      if (entry.event.type !== 'open') throw new Error('Missing open');
      entry.event.checkpointSha256 = '0'.repeat(64);
      replaceEntry(history, index, entry);
      expect(validateStrictV2History(history, BINDING).ok).toBe(false);
    });

    it('rejects a zero-cost success with positive tokens', () => {
      const history = acceptedHistory();
      const entries = history.journal.map((j) => strictV2Decode(j) as StrictV2JournalEntry);
      const index = entries.findIndex((e) => e.event.type === 'success');
      expect(index).toBeGreaterThan(0);
      const entry = entries[index];
      if (entry.event.type !== 'success') throw new Error('Missing success');
      expect(entry.event.cost.inputTokens).toBeGreaterThan(0);
      entry.event.cost.costUsd = 0;
      history.costs[0].costUsd = 0;
      history.root.spendUsd = 0;
      replaceEntry(history, index, entry);
      expect(validateStrictV2History(history, BINDING).ok).toBe(false);
    });

    it('rejects an injected orphan event with matching receipt and chain', () => {
      const history = acceptedHistory();
      const orphan: StrictV2JournalEntry = {
        version: 2,
        rootId: 'root',
        revision: history.journal.length + 1,
        generation: 1,
        operationId: 'injected-op',
        previousSha256: history.journal[history.journal.length - 1].sha256,
        event: { type: 'error' },
      };
      const bytes = strictV2Encode(orphan);
      history.journal.push(bytes);
      history.operationReceipts.push({
        operationId: orphan.operationId,
        journalSha256: bytes.sha256,
      });
      history.root.revision++;
      expect(validateStrictV2History(history, BINDING).ok).toBe(false);
    });

    it('accepts the persisted open, dispatch and success chain', () => {
      const history = acceptedHistory();
      expect(
        history.journal.map((j) => (strictV2Decode(j) as StrictV2JournalEntry).event.type),
      ).toEqual(['launch', 'open', 'dispatch', 'success', 'retire', 'drain', 'error']);
      expect(history.calls).toHaveLength(1);
      expect(history.costs).toHaveLength(1);
      expect(history.transcripts).toHaveLength(1);
      expect(validateStrictV2History(history, BINDING).ok).toBe(true);
    });
  });

  describe('cost publication integrity via raw rows', () => {
    it('adapts costs and transcripts from non-strict tables without loss', () => {
      const db = openTestDb();
      try {
        buildMinimalHistory(db);
        const raw = collectStrictV2RawHistory(db, 'root');
        const history = adaptStrictV2RawHistory(db, 'root');

        // Raw rows are preserved through the adapter
        expect(raw.costs.length).toBe(1);
        expect(raw.transcripts.length).toBe(1);

        // Adapted history preserves all fields
        expect(history.costs.length).toBe(1);
        expect(history.transcripts.length).toBe(1);
        expect(history.costs[0].id).toBe(raw.costs[0].id);
        expect(history.transcripts[0].id).toBe(raw.transcripts[0].id);
      } finally {
        db.close();
      }
    });
  });
});

// ── Helper: build minimal history ───────────────────────────────────────────
function buildMinimalHistory(db: Database.Database): void {
  const cpRow = db
    .prepare(
      'SELECT checkpoint_sha256 FROM strict_v2_checkpoints WHERE root_id = ? AND child_id = ?',
    )
    .get('root', 'child') as { checkpoint_sha256: string };

  // Launch
  const launchEvent = strictV2Encode({
    type: 'launch',
    snapshot_sha256: 'a'.repeat(64),
    worker_pid: process.pid,
    process_identity: 'boot:99',
  });
  db.prepare(
    `INSERT INTO strict_v2_journal (root_id, root_revision, protocol_version, operation_id,
    operation_type, generation, arguments_bytes, arguments_sha256, created_at)
    VALUES ('root', 1, 2, 'op-1', 'launch', 1, ?, ?, 'now')`,
  ).run(Buffer.from(launchEvent.json), launchEvent.sha256);
  db.prepare(
    `INSERT INTO strict_v2_operation_receipts (operation_id, root_id, generation, kind,
    arguments_bytes, arguments_sha256, result_bytes, result_sha256)
    VALUES ('op-1', 'root', 1, 'launch', ?, ?, x'7b2274797065223a317d', ?)`,
  ).run(Buffer.from(launchEvent.json), launchEvent.sha256, strictV2Encode({ type: 1 }).sha256);

  // Dispatch
  const dispatchEvent = strictV2Encode({
    type: 'dispatch',
    child_id: 'child',
    pre_child_revision: 0,
    actor_index: 0,
    call_id: 'call',
  });
  db.prepare(
    `INSERT INTO strict_v2_journal (root_id, root_revision, protocol_version, operation_id,
    operation_type, generation, child_id, pre_child_revision, post_child_revision,
    arguments_bytes, arguments_sha256, checkpoint_sha256, created_at)
    VALUES ('root', 2, 2, 'op-2', 'dispatch', 1, 'child', 0, 1, ?, ?, ?, 'now')`,
  ).run(Buffer.from(dispatchEvent.json), dispatchEvent.sha256, cpRow.checkpoint_sha256);
  db.prepare(
    `INSERT INTO strict_v2_operation_receipts (operation_id, root_id, generation, kind,
    arguments_bytes, arguments_sha256, result_bytes, result_sha256)
    VALUES ('op-2', 'root', 1, 'dispatch', ?, ?, x'7b2274797065223a317d', ?)`,
  ).run(Buffer.from(dispatchEvent.json), dispatchEvent.sha256, strictV2Encode({ type: 1 }).sha256);

  // Success
  const successEvent = strictV2Encode({
    type: 'success',
    child_id: 'child',
    pre_child_revision: 1,
    actor_index: 0,
    call_id: 'call',
    result: { content: 'answer', actType: 'written', isAiGenerated: true },
    cost: {
      id: 'call',
      runId: 'child',
      timestamp: 'now',
      provider: 'openai',
      model: 'm',
      inputTokens: 1,
      outputTokens: 0,
      costUsd: 0.000001,
    },
    transcript: {
      id: 'strict:call',
      run_id: 'child',
      sequence_number: 1,
      actor: 'a',
      act_type: 'written',
      content: 'answer',
      is_ai_generated: true,
      phase_id: 'phase',
      turn_act: 'plea',
      timestamp: 'now',
    },
  });
  db.prepare(
    `INSERT INTO strict_v2_journal (root_id, root_revision, protocol_version, operation_id,
    operation_type, generation, child_id, pre_child_revision, post_child_revision,
    arguments_bytes, arguments_sha256, checkpoint_sha256, created_at)
    VALUES ('root', 3, 2, 'op-3', 'success', 1, 'child', 1, 2, ?, ?, ?, 'now')`,
  ).run(Buffer.from(successEvent.json), successEvent.sha256, cpRow.checkpoint_sha256);
  db.prepare(
    `INSERT INTO strict_v2_operation_receipts (operation_id, root_id, generation, kind,
    arguments_bytes, arguments_sha256, result_bytes, result_sha256)
    VALUES ('op-3', 'root', 1, 'success', ?, ?, x'7b7d', ?)`,
  ).run(Buffer.from(successEvent.json), successEvent.sha256, strictV2Encode({}).sha256);
  const callReceipt = canonBlob({ phase: 'success', call_id: 'call' });
  db.prepare(
    `INSERT INTO strict_v2_call_receipts (call_id, phase, operation_id, root_id, generation, child_id, turn_ordinal, actor_index, receipt_bytes, receipt_sha256)
    VALUES ('call', 'success', 'op-3', 'root', 1, 'child', 1, 0, ?, ?)`,
  ).run(Buffer.from(callReceipt.json), callReceipt.sha256);

  // Retire
  const retireEvent = strictV2Encode({ type: 'retire', child_id: 'child', pre_child_revision: 2 });
  db.prepare(
    `INSERT INTO strict_v2_journal (root_id, root_revision, protocol_version, operation_id,
    operation_type, generation, child_id, pre_child_revision, post_child_revision,
    arguments_bytes, arguments_sha256, checkpoint_sha256, created_at)
    VALUES ('root', 4, 2, 'op-4', 'retire', 1, 'child', 2, 3, ?, ?, ?, 'now')`,
  ).run(Buffer.from(retireEvent.json), retireEvent.sha256, cpRow.checkpoint_sha256);
  db.prepare(
    `INSERT INTO strict_v2_operation_receipts (operation_id, root_id, generation, kind,
    arguments_bytes, arguments_sha256, result_bytes, result_sha256)
    VALUES ('op-4', 'root', 1, 'retire', ?, ?, x'7b2274797065223a317d', ?)`,
  ).run(Buffer.from(retireEvent.json), retireEvent.sha256, strictV2Encode({ type: 1 }).sha256);

  // Drain
  const drainEvent = strictV2Encode({
    type: 'drain',
    worker_pid: 99,
    process_identity: 'boot:99',
    state: 'drained',
  });
  db.prepare(
    `INSERT INTO strict_v2_journal (root_id, root_revision, protocol_version, operation_id,
    operation_type, generation, arguments_bytes, arguments_sha256, created_at)
    VALUES ('root', 5, 2, 'op-5', 'drain', 1, ?, ?, 'now')`,
  ).run(Buffer.from(drainEvent.json), drainEvent.sha256);
  db.prepare(
    `INSERT INTO strict_v2_operation_receipts (operation_id, root_id, generation, kind,
    arguments_bytes, arguments_sha256, result_bytes, result_sha256)
    VALUES ('op-5', 'root', 1, 'drain', ?, ?, x'7b2274797065223a317d', ?)`,
  ).run(Buffer.from(drainEvent.json), drainEvent.sha256, strictV2Encode({ type: 1 }).sha256);

  // The persisted revision is evidence, not inferred from the number of rows.
  db.prepare(`UPDATE strict_v2_roots SET root_revision = 5 WHERE root_id = 'root'`).run();
  // Update attempts to drained
  db.prepare(`UPDATE strict_v2_attempts SET state = 'draining' WHERE root_id = 'root'`).run();
  db.prepare(
    `UPDATE strict_v2_attempts SET state = 'drained', ended_at = 'now' WHERE root_id = 'root'`,
  ).run();

  // Add cost, transcript, outcome
  db.exec(`
    INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd, input_tokens, output_tokens)
      VALUES ('cost-1', 'child', 'now', 'openai', 'm', 0.000001, 1, 0);
    INSERT INTO transcripts (id, run_id, sequence_number, actor, act_type, content, is_ai_generated, phase_id, turn_act, timestamp)
      VALUES ('trans-1', 'child', 1, 'a', 'written', 'answer', true, 'phase', 'plea', 'now');
    INSERT INTO run_outcomes (id, run_id, procedure_id, fatti, diritto, motivazione, dispositivo, normalized_outcome)
      VALUES ('outcome-1', 'child', 'p', '', '', '', '', 'errored');
  `);
}
