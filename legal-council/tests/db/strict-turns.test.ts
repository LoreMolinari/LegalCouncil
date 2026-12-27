import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunConfig, RunStatus } from '../../src/types/engine.js';
import type {
  ChildCheckpoint,
  ChildTerminal,
  MachineCheckpoint,
  OpenTurn,
  RunSnapshot,
} from '../../src/types/run-store.js';
import { applyMigrations } from '../../src/db/migrations.js';
import { applyStrictSchemaV1 } from '../../src/db/strict-schema.js';
import { canonicalJson, canonicalJsonSha256 } from '../../src/db/strict-integrity.js';
import { createStrictTurns, type StrictTurnOperations } from '../../src/db/strict-turns.js';
import type { StrictActorValidator } from '../../src/db/strict-actors-view.js';
import { createStrictActors } from '../../src/db/strict-actors.js';

// ── Fixtures ────────────────────────────────────────────────────────────────

const OWNER_PID = process.pid; // Must match process.pid used by withStrictWrite
const EPOCH = 1;

const profile: RunConfig['profile'] = {
  fidelity: 'full',
  medium: 'written',
  judge_role: 'active',
  evidence_contest: true,
  length: 'standard',
};

const rootConfig: RunConfig = {
  id: 'root-run',
  case_id: 'civil-1',
  procedure_id: 'civil_ordinary',
  procedure_version: 1,
  n_runs: 2,
  profile,
  axes: [],
  name: 'test case',
  cost_estimate_usd: 5,
  cost_cap_usd: 50,
  status: 'running' as RunStatus,
  started_at: '2025-01-01T00:00:00.000Z',
  completed_at: null,
  total_spend_usd: 0,
};

const snapshot: RunSnapshot = {
  version: 1,
  engineRevision: 'test-v1',
  root: rootConfig,
  children: [
    { ...rootConfig, id: 'child-1', n_runs: 1, completed_at: null, total_spend_usd: 0 },
    { ...rootConfig, id: 'child-2', n_runs: 1, completed_at: null, total_spend_usd: 0 },
  ],
  procedure: {
    id: 'civil_ordinary',
    version: 1,
    label_it: 'Civil Ordinario',
    roles: [],
    phases: [],
    outcome: { raw: 'sentenza' },
  },
  dossier: {
    id: 'doss-1',
    case_id: 'civil-1',
    facts: '',
    issues: '',
    timeline: '',
    finalized: true,
  },
  provider: {
    provider: 'openai',
    baseUrl: 'https://api.example.test',
    model: 'gpt-4',
    maxTokens: 4096,
    maxTokensField: 'max_tokens',
    temperature: null,
    stream: false,
    streamUsage: false,
    timeoutMs: 30_000,
    extraBody: {},
    credentialScope: 'test',
  },
  pricing: {},
};

function initialCheckpoint(childId: string, revision = 1): ChildCheckpoint {
  return {
    version: 1,
    childId,
    revision,
    machine: {
      position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
      status: 'running',
      turnResults: {},
      phaseSummary: [],
      error: null,
      turnsTaken: 0,
    },
    openTurn: null,
    terminal: null,
  };
}

/** Minimal validator that accepts any well-structured view without side effects. */
function testValidator(): StrictActorValidator {
  return {
    validate(_input): true {
      return true;
    },
  };
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function seedDb(db: Database.Database): void {
  db.exec(
    "INSERT INTO cases (id, procedure_type, role, proceeding_start_date) VALUES ('civil-1', 'civil', 'attore', '2025-01-01')",
  );
  const insertRun = db.prepare(
    'INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json, status, started_at, profile_json, cost_estimate_usd, cost_cap_usd, parent_run_id, owner_pid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  // Root run (parent_run_id = NULL, owner_pid = process.pid).
  insertRun.run(
    rootConfig.id,
    rootConfig.case_id,
    rootConfig.procedure_id,
    String(rootConfig.procedure_version),
    rootConfig.n_runs,
    JSON.stringify(rootConfig.axes),
    'running',
    rootConfig.started_at,
    JSON.stringify(rootConfig.profile),
    rootConfig.cost_estimate_usd,
    rootConfig.cost_cap_usd,
    null,
    OWNER_PID,
  );
  // Children.
  for (const child of snapshot.children) {
    insertRun.run(
      child.id,
      child.case_id,
      child.procedure_id,
      String(child.procedure_version),
      child.n_runs,
      JSON.stringify(child.axes),
      'running',
      child.started_at,
      JSON.stringify(child.profile),
      child.cost_estimate_usd,
      child.cost_cap_usd,
      rootConfig.id,
      null,
    );
  }
}

/** Update a strict_checkpoint row directly for test setup. */
function updateCheckpoint(db: Database.Database, cp: ChildCheckpoint): void {
  db.prepare(
    'UPDATE strict_checkpoints SET revision = ?, checkpoint_json = ?, checkpoint_sha256 = ? WHERE child_id = ? AND root_id = ?',
  ).run(cp.revision, canonicalJson(cp), canonicalJsonSha256(cp), cp.childId, rootConfig.id);
}

/** Insert a strict_checkpoint for a child (initial revision). */
function seedCheckpoint(db: Database.Database, childId: string, cp: ChildCheckpoint): void {
  db.prepare('INSERT INTO strict_checkpoints VALUES (?, ?, 1, ?, ?, ?)').run(
    childId,
    rootConfig.id,
    cp.revision,
    canonicalJson(cp),
    canonicalJsonSha256(cp),
  );
}

/** Create a turn fixture. */
function makeTurn(ordinal = 1, visible = true, actorIds = ['attore']): OpenTurn {
  return {
    ordinal,
    phaseId: 'fase-1',
    turn: {
      actor: actorIds,
      act: 'costituzione',
    },
    roundIndex: null,
    visible,
    actors: actorIds.map((id) => ({
      actorId: id,
      progress: { state: 'pending' as const },
    })),
  };
}

/** Write the initial snapshot (strict_runs + strict_attempts) for testing. */
function seedStrictRoot(db: Database.Database): void {
  db.prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)').run(
    rootConfig.id,
    canonicalJson(snapshot),
    canonicalJsonSha256(snapshot),
  );
  db.exec(
    `INSERT INTO strict_attempts VALUES ('root-run', ${EPOCH}, ${OWNER_PID}, 'active', '2025-01-01T00:00:00.000Z', NULL)`,
  );
}

/** Make a write descriptor for child-1. */
function makeWrite(expectedRevision = 1): {
  lease: { rootId: string; epoch: number };
  childId: string;
  expectedRevision: number;
} {
  return { lease: { rootId: 'root-run', epoch: EPOCH }, childId: 'child-1', expectedRevision };
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('strict turns', () => {
  let db: Database.Database;
  let store: StrictTurnOperations;
  const validator = testValidator();

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = FULL');
    applyMigrations(db);
    db.transaction(() => applyStrictSchemaV1(db))();
    seedDb(db);
    seedStrictRoot(db);

    // Seed initial checkpoints for children.
    for (const child of snapshot.children) {
      const cp = initialCheckpoint(child.id);
      seedCheckpoint(db, child.id, cp);
    }

    store = createStrictTurns(db, validator);
  });

  afterEach(() => db.close());

  function currentWrite(): ReturnType<typeof makeWrite> {
    const row = db
      .prepare('SELECT revision FROM strict_checkpoints WHERE child_id = ?')
      .get('child-1') as { revision: number };
    return makeWrite(row.revision);
  }

  function recordProgress(
    index: number,
    state: 'succeeded' | 'dispatched' | 'pending' | 'uncertain',
    result: { content: string; actType: 'written' | 'oral' | 'ruling'; isAiGenerated: boolean },
    costComplete: boolean,
  ): void {
    if (state === 'pending') return;
    const actors = createStrictActors(db, validator);
    const callId = `call-${index}`;
    actors.dispatchActor(currentWrite(), index, callId);
    if (state === 'uncertain') actors.actorFailed(currentWrite(), index, callId, 'timeout', null);
    if (state === 'succeeded')
      actors.actorSucceeded(
        currentWrite(),
        index,
        callId,
        result,
        { id: callId, runId: 'child-1', provider: 'openai', model: 'gpt-4', costUsd: 0 },
        costComplete,
      );
  }

  // ── openTurn ────────────────────────────────────────────────────────────

  describe('openTurn', () => {
    function makeMachine(status: 'running' | 'completed' = 'running'): MachineCheckpoint {
      return {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status,
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: status === 'completed' ? 1 : 0,
      };
    }

    it('opens a turn inside a fenced immediate tx with revision bump', () => {
      const turn = makeTurn(1);
      const machine = makeMachine();
      const write = makeWrite(1);

      const result = store.openTurn(write, machine, turn);

      expect(result.childId).toBe('child-1');
      expect(result.revision).toBe(2); // 1 -> 2
      expect(result.openTurn).toEqual(turn);
      expect(result.terminal).toBeNull();
      expect(result.machine).toEqual(machine);

      // Root revision advanced.
      const rootRev = db
        .prepare('SELECT protocol_revision FROM strict_runs WHERE root_id = ?')
        .get('root-run') as { protocol_revision: number };
      expect(rootRev.protocol_revision).toBe(1);
    });

    it('requires an active epoch lease (wrong epoch or pid)', () => {
      const turn = makeTurn();
      const machine = makeMachine();

      // Wrong epoch
      expect(() =>
        store.openTurn(
          { lease: { rootId: 'root-run', epoch: 99 }, childId: 'child-1', expectedRevision: 1 },
          machine,
          turn,
        ),
      ).toThrow();

      // A matching epoch does not authorize a different recorded owner PID.
      db.prepare('UPDATE strict_attempts SET owner_pid = ?').run(OWNER_PID + 1);
      db.prepare('UPDATE runs SET owner_pid = ? WHERE id = ?').run(OWNER_PID + 1, 'root-run');
      expect(() =>
        store.openTurn(
          { lease: { rootId: 'root-run', epoch: 1 }, childId: 'child-1', expectedRevision: 1 },
          machine,
          turn,
        ),
      ).toThrow(/lease/i);
    });

    it('rejects stale or wrong child revision', () => {
      const turn = makeTurn();
      const machine = makeMachine();

      expect(() =>
        store.openTurn(
          { lease: { rootId: 'root-run', epoch: EPOCH }, childId: 'child-1', expectedRevision: 99 },
          machine,
          turn,
        ),
      ).toThrow();
    });

    it('rejects already-terminal children', () => {
      const machine = makeMachine('completed');
      const terminal: ChildTerminal = {
        status: 'completed',
        sentenza: {
          run_id: 'child-1',
          procedure_id: 'civil_ordinary',
          fatti: 'facts',
          diritto: 'law',
          motivazione: 'reasoning',
          dispositivo: 'not_applicable',
          normalized_outcome: 'not_applicable',
          labelled_simulata: true,
        },
      };

      // First terminalize.
      store.finishChild(makeWrite(1), machine, terminal);

      // Now try to open a turn.
      expect(() =>
        store.openTurn(
          { lease: { rootId: 'root-run', epoch: EPOCH }, childId: 'child-1', expectedRevision: 2 },
          machine,
          makeTurn(),
        ),
      ).toThrow(/running|terminal/i);
    });

    it('rejects invalid arguments', () => {
      expect(() => store.openTurn(null as any, null as any, null as any)).toThrow(/invalid/i);
      expect(() => store.openTurn({} as any, {} as any, {} as any)).toThrow();
    });

    it('rejects non-running children', () => {
      // Mark the child as completed in the checkpoint.
      const cp = initialCheckpoint('child-1');
      cp.machine.status = 'completed';
      updateCheckpoint(db, cp);

      const machine = makeMachine('completed');

      expect(() => store.openTurn(makeWrite(1), machine, makeTurn())).toThrow(/running/i);
    });

    it('verifies checkpoint hashes before accepting', () => {
      // Tamper with the checkpoint hash so fenceChild rejects.
      const badHash = 'a'.repeat(64);
      db.prepare(
        "UPDATE strict_checkpoints SET checkpoint_sha256 = ? WHERE child_id = 'child-1'",
      ).run(badHash);

      const machine = makeMachine();

      expect(() => store.openTurn(makeWrite(1), machine, makeTurn())).toThrow(
        /invalid|stale|hash/i,
      );
    });

    it('rejects nested in an existing transaction', () => {
      db.exec('BEGIN DEFERRED');
      expect(() => store.openTurn(makeWrite(1), makeMachine(), makeTurn())).toThrow(/nest/);
      db.exec('ROLLBACK');
    });

    it('rejects normal synchronous setting', () => {
      db.pragma('synchronous = NORMAL');
      expect(() => store.openTurn(makeWrite(1), makeMachine(), makeTurn())).toThrow(
        /FULL|synchronous/i,
      );
      db.pragma('synchronous = FULL');
    });

    it('creates the checkpoint with the turn embedded and hashes round-trip', () => {
      const turn = makeTurn(1);
      const machine = makeMachine();
      const write = makeWrite(1);

      store.openTurn(write, machine, turn);

      // Round-trip: read back and verify.
      const row = db
        .prepare(
          'SELECT checkpoint_json, checkpoint_sha256 FROM strict_checkpoints WHERE child_id = ?',
        )
        .get('child-1') as { checkpoint_json: string; checkpoint_sha256: string };
      expect(row.checkpoint_json).toBeDefined();
      const parsed = JSON.parse(row.checkpoint_json);
      expect(parsed.version).toBe(1);
      expect(parsed.childId).toBe('child-1');
      expect(parsed.revision).toBe(2);
      expect(parsed.openTurn).toEqual(turn);
      expect(row.checkpoint_sha256).toBe(canonicalJsonSha256(parsed));
    });
  });

  // ── checkpointTurn ──────────────────────────────────────────────────────

  describe('checkpointTurn', () => {
    function seedOpenTurn(
      actorStates: Array<{
        state: 'succeeded' | 'dispatched' | 'pending' | 'uncertain';
        result: { content: string; actType: 'written' | 'oral' | 'ruling'; isAiGenerated: boolean };
        costComplete: boolean;
      }>,
      visible = true,
    ): void {
      const actorIds = ['attore', 'difensore'];
      const turn = makeTurn(1, visible, actorIds);
      const machine: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'running',
        turnResults: { 'fase-1': {} },
        phaseSummary: [
          { phaseId: 'fase-1', status: 'in_progress', turnsCompleted: 0, turnsTotal: 2 },
        ],
        error: null,
        turnsTaken: 0,
      };
      // All actor progress is produced by the fenced actor operations and receipts.
      store.openTurn(makeWrite(1), machine, turn);
      actorStates.forEach((s, i) => recordProgress(i, s.state, s.result, s.costComplete));
    }

    it('checkpoints after all actors succeeded with complete cost', () => {
      seedOpenTurn([
        {
          state: 'succeeded',
          result: { content: 'attore text', actType: 'written', isAiGenerated: true },
          costComplete: true,
        },
        {
          state: 'succeeded',
          result: { content: 'difensore text', actType: 'written', isAiGenerated: true },
          costComplete: true,
        },
      ]);

      const machine: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'running',
        turnResults: { 'fase-1': { costituzione: 'done' } },
        phaseSummary: [
          { phaseId: 'fase-1', status: 'completed', turnsCompleted: 1, turnsTotal: 2 },
        ],
        error: null,
        turnsTaken: 1,
      };

      const result = store.checkpointTurn(currentWrite(), machine);

      expect(result.revision).toBe(7); // open + two dispatch/success pairs + retirement
      expect(result.openTurn).toBeNull(); // turn retired
      expect(result.terminal).toBeNull();
    });

    it('rejects unresolved dispatch', () => {
      seedOpenTurn([
        {
          state: 'dispatched',
          result: { content: '', actType: 'written', isAiGenerated: false },
          costComplete: false,
        },
        {
          state: 'pending',
          result: { content: '', actType: 'written', isAiGenerated: false },
          costComplete: false,
        },
      ]);

      const machine: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'running',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 0,
      };

      expect(() => store.checkpointTurn(currentWrite(), machine)).toThrow(/fully costed/i);
    });

    it('rejects partial cost (costComplete = false)', () => {
      seedOpenTurn([
        {
          state: 'succeeded',
          result: { content: 'attore text', actType: 'written', isAiGenerated: true },
          costComplete: true,
        },
        {
          state: 'succeeded',
          result: { content: 'difensore text', actType: 'written', isAiGenerated: true },
          costComplete: false,
        },
      ]);

      const machine: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'running',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 0,
      };

      expect(() => store.checkpointTurn(currentWrite(), machine)).toThrow(/fully costed/i);
    });

    it('rejects uncertain actors', () => {
      seedOpenTurn([
        {
          state: 'succeeded',
          result: { content: 'attore text', actType: 'written', isAiGenerated: true },
          costComplete: true,
        },
        {
          state: 'uncertain',
          result: { content: '', actType: 'written', isAiGenerated: false },
          costComplete: false,
        },
      ]);

      const machine: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'running',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 0,
      };

      expect(() => store.checkpointTurn(currentWrite(), machine)).toThrow(/fully costed/i);
    });

    it('preserves already published transcripts for visible turns', () => {
      seedOpenTurn(
        [
          {
            state: 'succeeded',
            result: { content: 'visible text', actType: 'written', isAiGenerated: true },
            costComplete: true,
          },
          {
            state: 'succeeded',
            result: { content: 'visible text 2', actType: 'oral', isAiGenerated: true },
            costComplete: true,
          },
        ],
        true,
      );

      const machine: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'running',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 0,
      };

      const before = store.readTranscript('child-1');
      store.checkpointTurn(currentWrite(), machine);

      const transcripts = store.readTranscript('child-1');
      expect(transcripts).toEqual(before);
      expect(transcripts.length).toBe(2);
      expect(transcripts[0].phase_id).toBe('fase-1');
      expect(transcripts[1].phase_id).toBe('fase-1');
    });

    it('writes no transcript for hidden turns', () => {
      const actorIds = ['sistema'];
      const turn = makeTurn(1, false, actorIds);
      const machine: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'running',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 0,
      };
      store.openTurn(makeWrite(1), machine, turn);
      recordProgress(
        0,
        'succeeded',
        { content: 'hidden text', actType: 'written', isAiGenerated: true },
        true,
      );

      const machine2: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'running',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 0,
      };
      store.checkpointTurn(currentWrite(), machine2);

      const transcripts = store.readTranscript('child-1');
      expect(transcripts.length).toBe(0);
    });

    it('rejects terminal children', () => {
      const terminal: ChildTerminal = {
        status: 'completed',
        sentenza: {
          run_id: 'child-1',
          procedure_id: 'civil_ordinary',
          fatti: 'facts',
          diritto: 'law',
          motivazione: 'reasoning',
          dispositivo: 'not_applicable',
          normalized_outcome: 'not_applicable',
          labelled_simulata: true,
        },
      };
      const machine: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'completed',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 1,
      };
      store.finishChild(makeWrite(1), machine, terminal);

      expect(() => store.checkpointTurn(makeWrite(2), machine)).toThrow(/terminal|not running/i);
    });

    it('rejects no open turn', () => {
      const machine: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'running',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 0,
      };

      expect(() => store.checkpointTurn(makeWrite(1), machine)).toThrow(/no running open turn/i);
    });

    it('enforces atomic cross-table update (all or nothing)', () => {
      seedOpenTurn([
        {
          state: 'succeeded',
          result: { content: 'attore text', actType: 'written', isAiGenerated: true },
          costComplete: true,
        },
        {
          state: 'succeeded',
          result: { content: 'difensore text', actType: 'written', isAiGenerated: true },
          costComplete: true,
        },
      ]);

      const machine: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'running',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 0,
      };

      // Reject after the write and prove the transaction rolls back both revisions and publications.
      const before = db
        .prepare('SELECT COUNT(*) AS n FROM transcripts WHERE run_id = ?')
        .get('child-1') as { n: number };
      const beforeRoot = db
        .prepare('SELECT protocol_revision FROM strict_runs WHERE root_id = ?')
        .get('root-run') as { protocol_revision: number };
      const write = currentWrite();
      const rejectingStore = createStrictTurns(db, {
        validate: ({ stage }) => {
          if (stage === 'after') throw new Error('reject after write');
          return true;
        },
      });
      expect(() => rejectingStore.checkpointTurn(write, machine)).toThrow(/validation/i);
      expect(currentWrite().expectedRevision).toBe(write.expectedRevision);
      expect(
        db.prepare('SELECT protocol_revision FROM strict_runs WHERE root_id = ?').get('root-run'),
      ).toEqual(beforeRoot);
      expect(
        db.prepare('SELECT COUNT(*) AS n FROM transcripts WHERE run_id = ?').get('child-1'),
      ).toEqual(before);

      const result = store.checkpointTurn(write, machine);
      const after = db
        .prepare('SELECT COUNT(*) AS n FROM transcripts WHERE run_id = ?')
        .get('child-1') as { n: number };
      expect(result.revision).toBe(7);
      expect(before.n).toBe(2);
      expect(after.n).toBe(before.n);
    });
  });

  // ── finishChild ──────────────────────────────────────────────────────────

  describe('finishChild', () => {
    const baseTerminal: Omit<ChildTerminal, 'status'> = {
      sentenza: {
        run_id: 'child-1',
        procedure_id: 'civil_ordinary',
        fatti: 'fatti',
        diritto: 'diritto',
        motivazione: 'motivazione',
        dispositivo: 'dispositivo',
        normalized_outcome: 'favourable',
        labelled_simulata: true,
      },
    };

    function completeChild(status: 'completed' | 'stopped' | 'stopped_at_cap'): ChildCheckpoint {
      const machine: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status,
        turnResults: {},
        phaseSummary: [{ phaseId: 'f1', status: 'completed', turnsCompleted: 1, turnsTotal: 1 }],
        error: null,
        turnsTaken: 1,
      };
      const terminal: ChildTerminal = {
        ...baseTerminal,
        status,
      };
      return store.finishChild(makeWrite(1), machine, terminal);
    }

    it('terminalizes a completed child', () => {
      const result = completeChild('completed');

      expect(result.revision).toBe(2);
      expect(result.terminal?.status).toBe('completed');
      expect(result.openTurn).toBeNull();
      expect(result.machine.status).toBe('completed');
    });

    it('terminalizes a stopped child', () => {
      const result = completeChild('stopped');

      expect(result.terminal?.status).toBe('stopped');
      expect(result.machine.status).toBe('stopped');
    });

    it('terminalizes a stopped_at_cap child', () => {
      const result = completeChild('stopped_at_cap');

      expect(result.terminal?.status).toBe('stopped_at_cap');
      expect(result.machine.status).toBe('stopped_at_cap');
    });

    it('rejects active provider calls (dispatched)', () => {
      // Open a turn and durably dispatch the actor.
      const turn = makeTurn(1);
      const machine: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'running',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 0,
      };
      store.openTurn(makeWrite(1), machine, turn);
      recordProgress(
        0,
        'dispatched',
        { content: '', actType: 'written', isAiGenerated: false },
        false,
      );

      const terminal: ChildTerminal = {
        ...baseTerminal,
        status: 'stopped',
      };
      const m: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'stopped',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 0,
      };

      expect(() => store.finishChild(currentWrite(), m, terminal)).toThrow(/ambiguous/i);
    });

    it('rejects active provider calls (uncertain)', () => {
      const turn = makeTurn(1);
      const machine: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'running',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 0,
      };
      store.openTurn(makeWrite(1), machine, turn);
      recordProgress(
        0,
        'uncertain',
        { content: '', actType: 'written', isAiGenerated: false },
        false,
      );

      const terminal: ChildTerminal = {
        ...baseTerminal,
        status: 'stopped',
      };
      const m: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'stopped',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 0,
      };

      expect(() => store.finishChild(currentWrite(), m, terminal)).toThrow(/ambiguous/i);
    });

    it('completed requires no open turn', () => {
      // Open a turn but don't settle it.
      const turn = makeTurn(1);
      const machine: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'running',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 0,
      };
      store.openTurn(makeWrite(1), machine, turn);

      const terminal: ChildTerminal = {
        ...baseTerminal,
        status: 'completed',
      };
      const m: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'completed',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 1,
      };

      expect(() => store.finishChild(makeWrite(2), m, terminal)).toThrow(/open turn/i);
    });

    it('stops preserve partial successful actors without fabricating errors', () => {
      // Open a turn and settle one actor successfully but not the other.
      const turn = makeTurn(1, false, ['attore', 'perito']);
      const machine: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'stopped',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 0,
      };
      store.openTurn(makeWrite(1), { ...machine, status: 'running' }, turn);
      recordProgress(
        0,
        'succeeded',
        { content: 'attore result', actType: 'written', isAiGenerated: true },
        true,
      );

      // finishChild with stopped status preserves partial success — pending
      // actors are NOT treated as active provider calls. It should succeed.
      const terminal: ChildTerminal = {
        ...baseTerminal,
        status: 'stopped',
      };

      const result = store.finishChild(currentWrite(), machine, terminal);

      expect(result.revision).toBe(5);
      expect(result.openTurn?.actors.map((actor) => actor.progress.state)).toEqual([
        'succeeded',
        'pending',
      ]);
      expect(result.terminal?.status).toBe('stopped');
      expect(result.machine.error).toBeNull();
    });

    it('rejects already-terminal children', () => {
      completeChild('completed');

      const terminal: ChildTerminal = {
        ...baseTerminal,
        status: 'stopped',
      };
      const m: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'stopped',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 0,
      };

      expect(() => store.finishChild(makeWrite(2), m, terminal)).toThrow(/terminal|not running/i);
    });

    it('rejects invalid machine status for terminal', () => {
      // Machine says running but terminal says completed.
      const machine: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'running',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 0,
      };
      const terminal: ChildTerminal = {
        ...baseTerminal,
        status: 'completed',
      };

      expect(() => store.finishChild(makeWrite(1), machine, terminal)).toThrow(
        /invalid child terminal/i,
      );
    });

    it('rejects invalid arguments', () => {
      expect(() => store.finishChild(null as any, null as any, null as any)).toThrow(/invalid/i);
    });

    it('rejects invalid terminal status', () => {
      const machine: MachineCheckpoint = {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'completed',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 1,
      };
      const terminal: ChildTerminal = {
        ...baseTerminal,
        status: 'errored' as 'completed',
      };

      expect(() => store.finishChild(makeWrite(1), machine, terminal)).toThrow(
        /terminal|recognized/i,
      );
    });

    it('advances the root protocol revision', () => {
      const initialRev = db
        .prepare('SELECT protocol_revision FROM strict_runs WHERE root_id = ?')
        .get('root-run') as { protocol_revision: number };
      expect(initialRev.protocol_revision).toBe(0);

      completeChild('completed');

      const finalRev = db
        .prepare('SELECT protocol_revision FROM strict_runs WHERE root_id = ?')
        .get('root-run') as { protocol_revision: number };
      expect(finalRev.protocol_revision).toBe(1); // bumped by withStrictWrite
    });

    it('stores checkpoint hash that round-trips', () => {
      completeChild('completed');

      const row = db
        .prepare(
          'SELECT checkpoint_json, checkpoint_sha256 FROM strict_checkpoints WHERE child_id = ?',
        )
        .get('child-1') as { checkpoint_json: string; checkpoint_sha256: string };
      // Parse the stored JSON back to an object and re-hash to verify consistency.
      const parsed = JSON.parse(row.checkpoint_json);
      expect(row.checkpoint_sha256).toBe(canonicalJsonSha256(parsed));
    });
  });

  // ── readTranscript / readCostEvents ──────────────────────────────────────

  describe('readTranscript / readCostEvents', () => {
    it('returns empty arrays for a fresh child', () => {
      const transcripts = store.readTranscript('child-1');
      const costs = store.readCostEvents('child-1');
      expect(transcripts).toEqual([]);
      expect(costs).toEqual([]);
    });

    it('returns strict-prefixed transcript entries', () => {
      // Insert a transcript entry directly (simulating actorSucceeded).
      db.exec(
        `INSERT INTO transcripts (id, run_id, sequence_number, actor, act_type, content,
          is_ai_generated, phase_id, turn_act, timestamp, created_at)
        VALUES ('strict:call-1', 'child-1', 1, 'attore', 'written', 'hello', 1, 'f1', 'act', 't', 't')`,
      );

      const transcripts = store.readTranscript('child-1');
      expect(transcripts.length).toBe(1);
      expect(transcripts[0].id).toBe('strict:call-1');
      expect(transcripts[0].is_ai_generated).toBe(true);
    });

    it('returns cost events for the child', () => {
      db.exec(
        "INSERT INTO cost_events VALUES ('cost-1', 'child-1', 't1', 'openai', 'gpt-4', 1.5, 100, 50, 150)",
      );

      const costs = store.readCostEvents('child-1');
      expect(costs.length).toBe(1);
      expect(costs[0].timestamp).toBe('t1');
      // CostEvent uses snake_case per the type definition
      expect(costs[0].cost_usd).toBe(1.5);
      expect(costs[0].provider).toBe('openai');
    });
  });
});
