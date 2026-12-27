import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyMigrations } from '../../src/db/migrations.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type { MachineCheckpoint, OpenTurn } from '../../src/types/run-store.js';
import type { StrictWorkerIdentity } from '../../src/engine/strict-worker-contract.js';

function createTestDb(): { db: Database.Database; dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'strict-v2-writes-'));
  const path = join(dir, 'test.sqlite');
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  applyMigrations(db);
  return { db, dir, path };
}

let dir: string;
let db: Database.Database;

function seedRun(rootId = 'root'): void {
  db.exec(`
    INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
      VALUES ('case', 'civil', 'judge', '2025-01-01');
    INSERT INTO runs (id, case_id, parent_run_id, status, cost_cap_usd, owner_pid)
      VALUES ('${rootId}', 'case', NULL, 'running', 100, ${process.pid});
    INSERT INTO runs (id, case_id, parent_run_id, status, cost_cap_usd)
      VALUES ('child', 'case', '${rootId}', 'running', 100);
  `);
}

function seedStrictV2Root(rootId: string, epoch: number, pid: number, pricingDay?: string): void {
  const pricing = {
    version: 'token-v1',
    inputUsdPerMillion: 1,
    outputUsdPerMillion: 1,
    ...(pricingDay ? { policy: { validFrom: pricingDay, validThrough: pricingDay } } : {}),
  };
  const snap = strictV2Encode({
    protocol: 2,
    origin: 'strict-initial-launch',
    engineRevision: 'strict-worker-v1',
    pricing,
    run: {
      version: 1,
      engineRevision: 'strict-worker-v1',
      root: {
        id: rootId,
        case_id: 'case',
        procedure_id: 'p',
        procedure_version: 1,
        n_runs: 1,
        name: 'test',
        cost_estimate_usd: 1,
        cost_cap_usd: 100,
        status: 'running',
        started_at: new Date().toISOString(),
        completed_at: null,
        total_spend_usd: 0,
      },
      children: [],
      procedure: { id: 'p', version: 1, label_it: 'T', roles: [], phases: [], outcome: {} },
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
        credentialScope: 'scope',
      },
      pricing,
    },
  });

  db.prepare(
    `INSERT INTO strict_v2_roots (root_id, protocol_version, engine_revision, launch_origin, snapshot_bytes, snapshot_sha256, full_cap, root_revision, active_generation)
     VALUES (?, 2, 'strict-worker-v1', 'strict_initial_launch', ?, ?, 100, 0, ?)`,
  ).run(rootId, Buffer.from(snap.json), snap.sha256, epoch);

  db.prepare(
    `INSERT INTO strict_v2_attempts (root_id, generation, worker_pid, handshake_nonce_id, process_identity, state, started_at)
     VALUES (?, ?, ?, 'test-nonce', 'test-process', 'active', ?)`,
  ).run(rootId, epoch, pid, new Date().toISOString());

  // Seed initial checkpoint for child 'child'
  const initialCp = strictV2Encode({
    version: 1,
    childId: 'child',
    revision: 1,
    machine: {
      position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
      status: 'pending',
      turnResults: {},
      phaseSummary: [],
      error: null,
      turnsTaken: 0,
    },
    openTurn: null,
    terminal: null,
  });
  db.prepare(
    `INSERT INTO strict_v2_checkpoints (root_id, child_id, child_revision, checkpoint_bytes, checkpoint_sha256)
     VALUES (?, 'child', 1, ?, ?)`,
  ).run(rootId, Buffer.from(initialCp.json), initialCp.sha256);
}

beforeEach(() => {
  const { db: testDb, dir: testDir } = createTestDb();
  db = testDb;
  dir = testDir;
  seedRun();
  seedStrictV2Root('root', 1, process.pid, new Date().toISOString().slice(0, 10));
  prepareStrictV2Writer(db);
});

afterEach(() => {
  vi.useRealTimers();
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

function identity(): StrictWorkerIdentity {
  return {
    pid: process.pid,
    processIdentity: 'test-process',
    handshakeId: 'test-nonce',
  };
}

function machine(): MachineCheckpoint {
  return {
    position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
    status: 'running',
    turnResults: {},
    phaseSummary: [],
    error: null,
    turnsTaken: 0,
  };
}

function makeTurn(): OpenTurn {
  return {
    ordinal: 1,
    phaseId: 'p',
    turn: { actor: 'a', act: 'plea', schema: '', note: '', guarantee: '' },
    roundIndex: null,
    visible: true,
    actors: [{ actorId: 'a', progress: { state: 'pending' } }],
  };
}

describe('strict-v2 worker writes adapter', () => {
  it('rejects every worker-facing mutation inside an outer transaction', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    });
    const write = { lease: { rootId: 'root', epoch: 1 }, childId: 'child', expectedRevision: 1 };
    const terminal = {
      status: 'completed' as const,
      sentenza: {
        run_id: 'child',
        procedure_id: 'p',
        fatti: '',
        diritto: '',
        motivazione: '',
        dispositivo: '',
        normalized_outcome: 'favourable',
        labelled_simulata: true as const,
      },
    };
    const operations = [
      () => writes.openTurn(identity(), write, machine(), makeTurn()),
      () => writes.dispatchActor(identity(), write, 0, 'call'),
      () =>
        writes.actorSucceeded(
          identity(),
          write,
          0,
          'call',
          { content: 'result', actType: 'written', isAiGenerated: true },
          null,
          false,
        ),
      () => writes.actorFailed(identity(), write, 0, 'call', 'error', null),
      () => writes.checkpointTurn(identity(), write, machine()),
      () => writes.finishChild(identity(), write, machine(), terminal),
    ];
    for (const operation of operations) {
      expect(() =>
        strictV2Write(db, () => {
          operation();
        }),
      ).toThrow(/cannot nest/);
    }
    expect(db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get()).toBe(0);
    expect(db.prepare('SELECT child_revision FROM strict_v2_checkpoints').pluck().get()).toBe(1);
  });
  it('persists a dispatch receipt atomically with its journal and checkpoint', () => {
    // The synthetic root here is diagnostic, not an accepted replay history.
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    });
    const write = (expectedRevision: number) => ({
      lease: { rootId: 'root', epoch: 1 },
      childId: 'child',
      expectedRevision,
    });
    writes.openTurn(identity(), write(1), machine(), makeTurn());
    writes.dispatchActor(identity(), write(2), 0, 'call-gap');
    const row = db
      .prepare(
        "SELECT operation_id, arguments_bytes FROM strict_v2_journal WHERE operation_type = 'call_dispatch'",
      )
      .get() as { operation_id: string; arguments_bytes: Buffer };
    const envelope = JSON.parse(row.arguments_bytes.toString()) as { arguments: unknown };
    expect(envelope.arguments).toEqual({
      callId: 'call-gap',
      phase: 'dispatch',
      childId: 'child',
      turnOrdinal: 1,
      actorIndex: 0,
      receipt: {},
    });
    expect(
      db.prepare('SELECT call_id, phase, operation_id FROM strict_v2_call_receipts').all(),
    ).toEqual([{ call_id: 'call-gap', phase: 'dispatch', operation_id: row.operation_id }]);
    expect(db.prepare('SELECT child_revision FROM strict_v2_checkpoints').pluck().get()).toBe(3);
  });

  it('rejects nested dispatch before reporting created', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    });
    const write = (expectedRevision: number) => ({
      lease: { rootId: 'root', epoch: 1 },
      childId: 'child',
      expectedRevision,
    });
    writes.openTurn(identity(), write(1), machine(), makeTurn());
    let reportedCreated = false;
    expect(() =>
      strictV2Write(db, () => {
        const dispatch = writes.dispatchActor(identity(), write(2), 0, 'rolled-back-call');
        reportedCreated = dispatch.kind === 'created';
        throw new Error('outer transaction rolled back');
      }),
    ).toThrow(/cannot nest/);
    expect(reportedCreated).toBe(false);
    expect(db.prepare('SELECT child_revision FROM strict_v2_checkpoints').pluck().get()).toBe(2);
    expect(
      db
        .prepare("SELECT count(*) FROM strict_v2_call_receipts WHERE call_id = 'rolled-back-call'")
        .pluck()
        .get(),
    ).toBe(0);
    expect(
      db
        .prepare("SELECT count(*) FROM strict_v2_journal WHERE operation_type = 'call_dispatch'")
        .pluck()
        .get(),
    ).toBe(0);
  });

  it('atomically publishes a costed visible settlement', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    });
    const write = (expectedRevision: number) => ({
      lease: { rootId: 'root', epoch: 1 },
      childId: 'child',
      expectedRevision,
    });
    writes.openTurn(identity(), write(1), machine(), makeTurn());
    writes.dispatchActor(identity(), write(2), 0, 'call-gap');
    const result = writes.actorSucceeded(
      identity(),
      write(3),
      0,
      'call-gap',
      { content: 'answer', actType: 'written', isAiGenerated: true },
      {
        id: 'call-gap',
        runId: 'child',
        provider: 'openai',
        model: 'm',
        costUsd: 0.000001,
        inputTokens: 1,
        outputTokens: 0,
      },
      true,
    );
    expect(result.checkpoint.openTurn?.actors[0].progress.state).toBe('succeeded');
    expect(result.transcript).toMatchObject({
      id: 'strict:call-gap',
      run_id: 'child',
      content: 'answer',
    });
    expect(
      db
        .prepare("SELECT COUNT(*) FROM strict_v2_call_receipts WHERE phase = 'success'")
        .pluck()
        .get(),
    ).toBe(1);
    for (const table of ['cost_events', 'transcripts']) {
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 1 });
    }
  });

  it('retains the unresolved dispatch when settlement crosses the frozen pricing window', () => {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    });
    const write = (expectedRevision: number) => ({
      lease: { rootId: 'root', epoch: 1 },
      childId: 'child',
      expectedRevision,
    });
    writes.openTurn(identity(), write(1), machine(), makeTurn());
    writes.dispatchActor(identity(), write(2), 0, 'call-midnight');
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${today}T00:00:00.000Z`).getTime() + 86_400_000);
    expect(() =>
      writes.actorSucceeded(
        identity(),
        write(3),
        0,
        'call-midnight',
        { content: 'answer', actType: 'written', isAiGenerated: true },
        {
          id: 'call-midnight',
          runId: 'child',
          provider: 'openai',
          model: 'm',
          costUsd: 0.000001,
          inputTokens: 1,
          outputTokens: 0,
        },
        true,
      ),
    ).toThrow('Strict v2 settlement outside pricing window');
    expect(db.prepare('SELECT phase FROM strict_v2_call_receipts').all()).toEqual([
      { phase: 'dispatch' },
    ]);
    expect(db.prepare('SELECT child_revision FROM strict_v2_checkpoints').pluck().get()).toBe(3);
    expect(db.prepare('SELECT COUNT(*) FROM cost_events').pluck().get()).toBe(0);
    expect(db.prepare('SELECT COUNT(*) FROM transcripts').pluck().get()).toBe(0);
    expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get('root')).toBe('running');
    expect(db.prepare('SELECT full_cap FROM strict_v2_roots').pluck().get()).toBe(100);
  });

  it('refuses a dated prepared dispatch when its pricing day has changed', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    });
    const write = (expectedRevision: number) => ({
      lease: { rootId: 'root', epoch: 1 },
      childId: 'child',
      expectedRevision,
    });
    writes.openTurn(identity(), write(1), machine(), makeTurn());
    const today = new Date().toISOString().slice(0, 10);
    const bound = {
      version: 'strict-dispatch-bound-v2' as const,
      bodySha256: 'a'.repeat(64),
      requestBytes: 100,
      costUpperBoundUsd: 1,
      pricingDate: today,
    };
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${today}T00:00:00.000Z`).getTime() + 86_400_000);
    expect(() => writes.dispatchActor(identity(), write(2), 0, 'stale-call', bound)).toThrow(
      'Dispatch blocked: prepared pricing day changed',
    );
    expect(db.prepare('SELECT COUNT(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
    expect(db.prepare('SELECT child_revision FROM strict_v2_checkpoints').pluck().get()).toBe(2);
  });

  it('rolls back the checkpoint and journal when a dispatch call ID conflicts with a cost', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    });
    const write = (expectedRevision: number) => ({
      lease: { rootId: 'root', epoch: 1 },
      childId: 'child',
      expectedRevision,
    });
    writes.openTurn(identity(), write(1), machine(), makeTurn());
    db.prepare(
      `INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd)
      VALUES ('used-call', 'child', 'now', 'openai', 'm', 0)`,
    ).run();
    expect(() => writes.dispatchActor(identity(), write(2), 0, 'used-call')).toThrow(
      /conflicts with cost event/,
    );
    expect(db.prepare('SELECT child_revision FROM strict_v2_checkpoints').pluck().get()).toBe(2);
    expect(db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get()).toBe(1);
    expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
  });

  it('rolls back a caught dispatch conflict even when the outer transaction commits', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    });
    const write = (expectedRevision: number) => ({
      lease: { rootId: 'root', epoch: 1 },
      childId: 'child',
      expectedRevision,
    });
    writes.openTurn(identity(), write(1), machine(), makeTurn());
    db.prepare(
      `INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd)
      VALUES ('used-call', 'child', 'now', 'openai', 'm', 0)`,
    ).run();
    strictV2Write(db, () => {
      expect(() => writes.dispatchActor(identity(), write(2), 0, 'used-call')).toThrow(
        /cannot nest/,
      );
    });
    expect(db.prepare('SELECT child_revision FROM strict_v2_checkpoints').pluck().get()).toBe(2);
    expect(db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get()).toBe(1);
    expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
  });

  it('enforces the persisted family cap without a caller guard', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    });
    const write = (expectedRevision: number) => ({
      lease: { rootId: 'root', epoch: 1 },
      childId: 'child',
      expectedRevision,
    });
    writes.openTurn(identity(), write(1), machine(), makeTurn());
    db.prepare(
      `INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd)
      VALUES ('existing-cost', 'child', 'now', 'openai', 'm', 100)`,
    ).run();
    expect(writes.dispatchActor(identity(), write(2), 0, 'new-call')).toEqual({
      kind: 'cap_refused',
    });
    expect(db.prepare('SELECT child_revision FROM strict_v2_checkpoints').pluck().get()).toBe(2);
    expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
    expect(db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get()).toBe(1);
  });

  it('records a bounded cap refusal using sibling spend', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    });
    const write = (expectedRevision: number) => ({
      lease: { rootId: 'root', epoch: 1 },
      childId: 'child',
      expectedRevision,
    });
    writes.openTurn(identity(), write(1), machine(), makeTurn());
    db.exec(`
      INSERT INTO runs (id, case_id, parent_run_id, status, cost_cap_usd)
      VALUES ('sibling', 'case', 'root', 'running', 100);
      INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd)
      VALUES ('sibling-cost', 'sibling', 'now', 'mock', 'm', 60);
    `);
    expect(
      writes.dispatchActor(identity(), write(2), 0, 'refused', {
        version: 'strict-dispatch-bound-v1',
        bodySha256: 'a'.repeat(64),
        requestBytes: 1,
        costUpperBoundUsd: 41,
      }),
    ).toMatchObject({ kind: 'cap_refused', checkpoint: { childId: 'child', revision: 3 } });
    expect(db.prepare('SELECT child_revision FROM strict_v2_checkpoints').pluck().get()).toBe(3);
    expect(db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get()).toBe(2);
    expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
  });

  it.each(['bad', -1, Infinity])('does not classify malformed cost %s as a refusal', (cost) => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    });
    const write = (expectedRevision: number) => ({
      lease: { rootId: 'root', epoch: 1 },
      childId: 'child',
      expectedRevision,
    });
    writes.openTurn(identity(), write(1), machine(), makeTurn());
    db.prepare(
      `INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd)
       VALUES ('bad-cost', 'child', 'now', 'mock', 'm', ?)`,
    ).run(cost);
    expect(() => writes.dispatchActor(identity(), write(2), 0, 'refused')).toThrow(
      /invalid ledger/,
    );
    expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
  });

  it('does not classify a missing cost identity as a cap refusal', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    });
    const write = (expectedRevision: number) => ({
      lease: { rootId: 'root', epoch: 1 },
      childId: 'child',
      expectedRevision,
    });
    writes.openTurn(identity(), write(1), machine(), makeTurn());
    db.exec(`
      INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd)
      VALUES (NULL, 'child', 'now', 'mock', 'm', 100);
    `);
    expect(() => writes.dispatchActor(identity(), write(2), 0, 'refused')).toThrow(
      /invalid ledger/,
    );
  });

  it('does not report a refusal when its outer commit fails', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
      costGuard: () => {
        db.exec(`
          CREATE TABLE deferred_parent (id INTEGER PRIMARY KEY);
          CREATE TABLE deferred_child (parent_id INTEGER REFERENCES deferred_parent(id)
            DEFERRABLE INITIALLY DEFERRED);
          INSERT INTO deferred_child VALUES (1);
        `);
        return 0;
      },
    });
    const write = (expectedRevision: number) => ({
      lease: { rootId: 'root', epoch: 1 },
      childId: 'child',
      expectedRevision,
    });
    writes.openTurn(identity(), write(1), machine(), makeTurn());
    expect(() => writes.dispatchActor(identity(), write(2), 0, 'refused')).toThrow(/FOREIGN KEY/);
    expect(db.inTransaction).toBe(false);
    expect(db.prepare('SELECT child_revision FROM strict_v2_checkpoints').pluck().get()).toBe(2);
    expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
  });

  it('commits a direct worker dispatch', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    });
    const write = (expectedRevision: number) => ({
      lease: { rootId: 'root', epoch: 1 },
      childId: 'child',
      expectedRevision,
    });
    writes.openTurn(identity(), write(1), machine(), makeTurn());
    expect(writes.dispatchActor(identity(), write(2), 0, 'new-call').kind).toBe('created');
    expect(db.prepare('SELECT child_revision FROM strict_v2_checkpoints').pluck().get()).toBe(3);
  });

  it('uses the same revision identity across rollback, changed payload and adapter recreation', () => {
    const opts = {
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    };
    const write = { lease: { rootId: 'root', epoch: 1 }, childId: 'child', expectedRevision: 1 };
    const operationId = () =>
      db.prepare('SELECT operation_id FROM strict_v2_journal').pluck().get() as string;
    let rolledBackId = '';
    db.function('remember_operation', (id: string) => {
      rolledBackId = id;
      return 0;
    });
    db.exec(
      "CREATE TEMP TRIGGER fail_open AFTER INSERT ON strict_v2_journal BEGIN SELECT remember_operation(NEW.operation_id); SELECT RAISE(ABORT, 'injected rollback'); END",
    );
    expect(() =>
      strictV2WorkerWrites(opts).openTurn(identity(), write, machine(), makeTurn()),
    ).toThrow(/injected rollback/);
    db.exec('DROP TRIGGER fail_open');
    expect(db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get()).toBe(0);
    const changed = { ...makeTurn(), phaseId: 'changed' };
    strictV2WorkerWrites(opts).openTurn(identity(), write, machine(), changed);
    expect(operationId()).toBe(rolledBackId);
    expect(operationId()).toMatch(/^worker-v2:[0-9a-f]{64}$/);
    expect(() =>
      strictV2WorkerWrites(opts).openTurn(identity(), write, machine(), changed),
    ).toThrow(/revision conflict/);
  });

  it('fails closed on an exact dispatch retry, including after a lost acknowledgement', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    });
    const write = (revision: number) => ({
      lease: { rootId: 'root', epoch: 1 },
      childId: 'child',
      expectedRevision: revision,
    });
    writes.openTurn(identity(), write(1), machine(), makeTurn());
    const dispatch = () => writes.dispatchActor(identity(), write(2), 0, 'call-a');
    const created = dispatch();
    expect(created.kind).toBe('created');
    let providerCalls = created.kind === 'created' ? 1 : 0;
    for (const retry of [
      dispatch,
      () => writes.dispatchActor(identity(), write(2), 0, 'different-call'),
    ]) {
      expect(() => {
        if (retry().kind === 'created') providerCalls++;
      }).toThrow(/revision conflict/);
    }
    expect(providerCalls).toBe(1);
    const ids = db
      .prepare('SELECT operation_id FROM strict_v2_journal ORDER BY root_revision')
      .pluck()
      .all();
    expect(new Set(ids).size).toBe(2);
    expect(db.prepare('SELECT count(*) FROM strict_v2_operation_receipts').pluck().get()).toBe(2);
  });

  it('never reports a journal replay as a newly created dispatch even if a checkpoint is rewound', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    });
    const write = (revision: number) => ({
      lease: { rootId: 'root', epoch: 1 },
      childId: 'child',
      expectedRevision: revision,
    });
    writes.openTurn(identity(), write(1), machine(), makeTurn());
    const prior = db
      .prepare(
        "SELECT child_revision, checkpoint_bytes, checkpoint_sha256 FROM strict_v2_checkpoints WHERE child_id = 'child'",
      )
      .get() as {
      child_revision: number;
      checkpoint_bytes: Buffer;
      checkpoint_sha256: string;
    };
    const dispatch = () => writes.dispatchActor(identity(), write(2), 0, 'call-a');
    expect(dispatch().kind).toBe('created');
    // Model inconsistent evidence without removing the immutable dispatch journal/receipt.
    db.prepare(
      "UPDATE strict_v2_checkpoints SET child_revision = ?, checkpoint_bytes = ?, checkpoint_sha256 = ? WHERE child_id = 'child'",
    ).run(prior.child_revision, prior.checkpoint_bytes, prior.checkpoint_sha256);
    expect(dispatch).toThrow(/unresolved durable dispatch/);
    // A different payload at the same consumed revision must not acquire a new ID either.
    expect(() => writes.dispatchActor(identity(), write(2), 0, 'call-b')).toThrow(
      /unresolved durable dispatch/,
    );
    expect(
      db
        .prepare(
          "SELECT child_revision, checkpoint_bytes, checkpoint_sha256 FROM strict_v2_checkpoints WHERE child_id = 'child'",
        )
        .get(),
    ).toEqual(prior);
    expect(db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get()).toBe(2);
    expect(db.prepare('SELECT count(*) FROM strict_v2_operation_receipts').pluck().get()).toBe(2);
  });

  it.each(['hash', 'revision', 'child'])('rejects an untrustworthy checkpoint %s', (corruption) => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    });
    if (corruption === 'hash') {
      db.prepare(
        "UPDATE strict_v2_checkpoints SET checkpoint_sha256 = ? WHERE child_id = 'child'",
      ).run('0'.repeat(64));
    } else if (corruption === 'revision') {
      db.prepare(
        "UPDATE strict_v2_checkpoints SET child_revision = 2 WHERE child_id = 'child'",
      ).run();
    } else {
      const bytes = db
        .prepare("SELECT checkpoint_bytes FROM strict_v2_checkpoints WHERE child_id = 'child'")
        .pluck()
        .get() as Buffer;
      const cp = JSON.parse(bytes.toString());
      cp.childId = 'another-child';
      const encoded = strictV2Encode(cp);
      db.prepare(
        "UPDATE strict_v2_checkpoints SET checkpoint_bytes = ?, checkpoint_sha256 = ? WHERE child_id = 'child'",
      ).run(Buffer.from(encoded.json), encoded.sha256);
    }
    const write = { lease: { rootId: 'root', epoch: 1 }, childId: 'child', expectedRevision: 1 };
    expect(() => writes.openTurn(identity(), write, machine(), makeTurn())).toThrow();
    expect(db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get()).toBe(0);
  });

  it('rolls back a killed writer without losing a prior actor result', async () => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    const fresh = createTestDb();
    db = fresh.db;
    dir = fresh.dir;
    const worker = spawn(
      process.execPath,
      [
        resolve('node_modules/vite-node/vite-node.mjs'),
        resolve('tests/db/strict-v2-crash-worker.ts'),
        fresh.path,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let errors = '';
    worker.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      errors += chunk;
    });
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolveExit, reject) => {
        worker.once('error', reject);
        worker.once('exit', (code, signal) => resolveExit({ code, signal }));
      },
    );
    seedRun();
    db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(worker.pid);
    seedStrictV2Root('root', 1, worker.pid!);
    const ready = Promise.race([
      once(worker.stdout, 'data').then(([data]) => String(data)),
      exit.then(() => {
        throw new Error(`worker exited early: ${errors}`);
      }),
    ]);
    worker.stdin.write('go');
    expect(await ready).toBe('ready\n');
    const checkpoint = () =>
      db
        .prepare(
          'SELECT child_revision, checkpoint_bytes, checkpoint_sha256 FROM strict_v2_checkpoints WHERE root_id = ? AND child_id = ?',
        )
        .get('root', 'child');
    const before = checkpoint();
    const count = db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get();
    const receipts = () =>
      db.prepare('SELECT call_id, phase FROM strict_v2_call_receipts ORDER BY phase').all();
    const committedReceipts = [
      { call_id: 'call-a', phase: 'dispatch' },
      { call_id: 'call-a', phase: 'success' },
    ];
    expect(receipts()).toEqual(committedReceipts);
    worker.stdin.end('crash');
    expect(await exit, errors).toEqual({ code: null, signal: 'SIGKILL' });
    expect(checkpoint()).toEqual(before);
    expect(db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get()).toBe(count);
    expect(receipts()).toEqual(committedReceipts);
    const stored = db
      .prepare(
        'SELECT checkpoint_bytes FROM strict_v2_checkpoints WHERE root_id = ? AND child_id = ?',
      )
      .pluck()
      .get('root', 'child') as Buffer;
    const committed = JSON.parse(stored.toString());
    expect(committed.openTurn.actors[0].progress).toMatchObject({
      state: 'succeeded',
      callId: 'call-a',
      result: { content: 'first' },
      costComplete: true,
    });
    expect(committed.openTurn.actors[1].progress).toEqual({ state: 'pending' });
  });

  it('preserves earlier actor progress and rolls back invalid transitions', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    });
    const turn = makeTurn();
    turn.actors.push({ actorId: 'b', progress: { state: 'pending' } });
    const write = (revision: number) => ({
      lease: { rootId: 'root', epoch: 1 },
      childId: 'child',
      expectedRevision: revision,
    });
    writes.openTurn(identity(), write(1), machine(), turn);
    writes.dispatchActor(identity(), write(2), 0, 'call-a');
    const result = { content: 'first', actType: 'written' as const, isAiGenerated: true };
    const cost = { id: 'call-a', runId: 'child', provider: 'test', model: 'test', costUsd: 0 };
    writes.actorSucceeded(identity(), write(3), 0, 'call-a', result, cost, true);
    expect(() => writes.dispatchActor(identity(), write(4), 1, 'call-b')).not.toThrow();
    const checkpoint = writes.actorSucceeded(
      identity(),
      write(5),
      1,
      'call-b',
      { ...result, content: 'second' },
      { ...cost, id: 'call-b' },
      true,
    ).checkpoint;
    expect(checkpoint.openTurn?.actors).toEqual([
      {
        actorId: 'a',
        progress: { state: 'succeeded', callId: 'call-a', result, costComplete: true },
      },
      {
        actorId: 'b',
        progress: {
          state: 'succeeded',
          callId: 'call-b',
          result: { ...result, content: 'second' },
          costComplete: true,
        },
      },
    ]);
    const before = db
      .prepare(
        'SELECT child_revision, checkpoint_bytes, checkpoint_sha256 FROM strict_v2_checkpoints WHERE root_id = ? AND child_id = ?',
      )
      .get('root', 'child');
    const count = db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get();
    expect(() => writes.dispatchActor(identity(), write(6), 0, 'again')).toThrow(/transition/);
    expect(() => writes.actorFailed(identity(), write(5), 1, 'call-b', 'error', null)).toThrow(
      /revision/,
    );
    expect(
      db
        .prepare(
          'SELECT child_revision, checkpoint_bytes, checkpoint_sha256 FROM strict_v2_checkpoints WHERE root_id = ? AND child_id = ?',
        )
        .get('root', 'child'),
    ).toEqual(before);
    expect(db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get()).toBe(count);
  });
  it('rejects verifyLease with wrong PID', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
      costGuard: () => 50,
    });
    const wrongIdentity = { ...identity(), pid: process.pid + 999 };
    expect(() => writes.verifyLease(wrongIdentity, { rootId: 'root', epoch: 1 })).toThrow(
      /PID mismatch/,
    );
  });

  it('rejects verifyLease with wrong handshake nonce', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
      costGuard: () => 50,
    });
    const wrongIdentity = { ...identity(), handshakeId: 'wrong-nonce' };
    expect(() => writes.verifyLease(wrongIdentity, { rootId: 'root', epoch: 1 })).toThrow(
      /handshake nonce mismatch/,
    );
  });

  it('rejects verifyLease with wrong process identity', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
      costGuard: () => 50,
    });
    const wrongIdentity = { ...identity(), processIdentity: 'wrong-process' };
    expect(() => writes.verifyLease(wrongIdentity, { rootId: 'root', epoch: 1 })).toThrow(
      /process identity mismatch/,
    );
  });

  it('accepts verifyLease with matching identity', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
      costGuard: () => 50,
    });
    expect(() => writes.verifyLease(identity(), { rootId: 'root', epoch: 1 })).not.toThrow();
  });

  it('rejects a separate process copying the live owner identity', async () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    });
    const lease = { rootId: 'root', epoch: 1 };
    expect(() => writes.verifyLease(identity(), lease)).not.toThrow();
    const child = spawn(
      process.execPath,
      [
        resolve('node_modules/vite-node/vite-node.mjs'),
        resolve('tests/db/strict-v2-verify-lease-worker.ts'),
        join(dir, 'test.sqlite'),
        String(process.pid),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let output = '';
    let errors = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (errors += chunk.toString()));
    const [code] = await once(child, 'exit');
    expect(code, errors).toBe(0);
    expect(output).toMatch(/PID mismatch/);
    expect(() => writes.verifyLease(identity(), lease)).not.toThrow();
    expect(db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get()).toBe(0);
  });

  it.each([
    ['status', "UPDATE runs SET status = 'errored' WHERE id = 'root'"],
    ['owner', "UPDATE runs SET owner_pid = NULL WHERE id = 'root'"],
    ['cap', "UPDATE runs SET cost_cap_usd = 99 WHERE id = 'root'"],
  ])('rejects worker writes when the root %s no longer matches', (_name, sql) => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
    });
    db.exec(sql);
    const before = db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get();
    const write = { lease: { rootId: 'root', epoch: 1 }, childId: 'child', expectedRevision: 1 };
    expect(() => writes.verifyLease(identity(), write.lease)).toThrow(/root reservation mismatch/);
    expect(() => writes.openTurn(identity(), write, machine(), makeTurn())).toThrow(
      /root reservation mismatch/,
    );
    expect(db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get()).toBe(before);
    expect(db.prepare('SELECT child_revision FROM strict_v2_checkpoints').pluck().get()).toBe(1);
  });

  it('owns an immediate transaction for direct worker calls', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
      costGuard: () => 50,
    });
    // Seed an independent child for this direct call.
    db.prepare(
      "INSERT INTO runs (id, case_id, parent_run_id, status, cost_cap_usd) VALUES ('root:child', 'case', 'root', 'running', 100)",
    ).run();
    const cp = strictV2Encode({
      version: 1,
      childId: 'root:child',
      revision: 1,
      machine: machine(),
      openTurn: null,
      terminal: null,
    });
    db.prepare(
      'INSERT INTO strict_v2_checkpoints (root_id, child_id, child_revision, checkpoint_bytes, checkpoint_sha256) VALUES (?, ?, ?, ?, ?)',
    ).run('root', 'root:child', 1, Buffer.from(cp.json), cp.sha256);
    const fakeWrite = {
      lease: { rootId: 'root', epoch: 1 },
      childId: 'root:child',
      expectedRevision: 1,
    };
    expect(writes.openTurn(identity(), fakeWrite, machine(), makeTurn()).revision).toBe(2);
    expect(db.inTransaction).toBe(false);
  });

  it('rejects dispatch when cost guard returns null (cap reached)', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
      costGuard: () => null,
    });
    const fakeWrite = {
      lease: { rootId: 'root', epoch: 1 },
      childId: 'child',
      expectedRevision: 1,
    };
    expect(() => writes.dispatchActor(identity(), fakeWrite, 0, 'call-1')).toThrow();
  });

  it('rejects openTurn for non-existent checkpoint', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
      costGuard: () => 50,
    });
    const fakeWrite = {
      lease: { rootId: 'root', epoch: 1 },
      childId: 'root:missing',
      expectedRevision: 1,
    };
    expect(() => writes.openTurn(identity(), fakeWrite, machine(), makeTurn())).toThrow(
      /Checkpoint missing/,
    );
  });

  it('rejects direct actorSucceeded for a missing child', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
      costGuard: () => 50,
    });
    const fakeWrite = {
      lease: { rootId: 'root', epoch: 1 },
      childId: 'root:child',
      expectedRevision: 1,
    };
    expect(() =>
      writes.actorSucceeded(
        identity(),
        fakeWrite,
        0,
        'call-1',
        { content: 'answer', actType: 'written' as never, isAiGenerated: true },
        { id: 'c', runId: 'child', provider: 'openai', model: 'm', costUsd: 0.001 },
        true,
      ),
    ).toThrow(/Checkpoint missing/);
  });

  it('rejects direct finishChild for a missing child', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
      costGuard: () => 50,
    });
    const fakeWrite = {
      lease: { rootId: 'root', epoch: 1 },
      childId: 'root:child',
      expectedRevision: 1,
    };
    expect(() =>
      writes.finishChild(identity(), fakeWrite, machine(), {
        status: 'completed',
        sentenza: {
          run_id: 'child',
          procedure_id: 'p',
          fatti: 'facts',
          diritto: 'diritto',
          motivazione: 'motivation',
          dispositivo: 'dispositivo',
          normalized_outcome: 'favourable',
          labelled_simulata: true,
        },
      }),
    ).toThrow(/Checkpoint missing/);
  });

  it('rejects direct checkpointTurn for a missing child', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
      costGuard: () => 50,
    });
    const fakeWrite = {
      lease: { rootId: 'root', epoch: 1 },
      childId: 'root:child',
      expectedRevision: 1,
    };
    expect(() => writes.checkpointTurn(identity(), fakeWrite, machine())).toThrow(
      /Checkpoint missing/,
    );
  });

  it('rejects direct actorFailed for a missing child', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
      costGuard: () => 50,
    });
    const fakeWrite = {
      lease: { rootId: 'root', epoch: 1 },
      childId: 'root:child',
      expectedRevision: 1,
    };
    expect(() => writes.actorFailed(identity(), fakeWrite, 0, 'call-1', 'error', null)).toThrow(
      /Checkpoint missing/,
    );
  });

  it('rejects verifyLease for non-existent epoch', () => {
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'test-nonce',
      costGuard: () => 50,
    });
    expect(() => writes.verifyLease(identity(), { rootId: 'root', epoch: 99 })).toThrow(
      /inactive generation/,
    );
  });
});
