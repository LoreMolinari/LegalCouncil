import Database from 'better-sqlite3';
import { applyMigrations } from '../../src/db/migrations.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import {
  appendStrictV2Event,
  createStrictV2InitialHistory,
} from '../../src/db/strict-v2-journal.js';
import {
  advanceTurn,
  completeTurn,
  createMachineState,
  turnKey,
} from '../../src/engine/state-machine.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { save } from '../../src/engine/strict-worker-state.js';
import type { StrictV2Snapshot } from '../../src/types/strict-v2-history.js';
import type { StrictV2DispatchBound } from '../../src/types/strict-v2-dispatch.js';

export function strictV2InitialFixture(
  path = ':memory:',
  suffix = '',
): {
  db: Database.Database;
  input: Parameters<typeof createStrictV2InitialHistory>[1];
} {
  const db = new Database(path);
  if (path !== ':memory:') db.pragma('journal_mode = WAL');
  prepareStrictV2Writer(db);
  applyMigrations(db);
  const caseId = `case${suffix}`;
  const rootId = `root${suffix}`;
  const childId = `child${suffix}`;
  db.prepare(
    "INSERT INTO cases (id, procedure_type, role, proceeding_start_date) VALUES (?, 'civil', 'attore', '2025-01-01')",
  ).run(caseId);
  db.prepare(
    "INSERT INTO runs (id, case_id, parent_run_id, status, cost_cap_usd, owner_pid) VALUES (?, ?, NULL, 'running', 2, ?), (?, ?, ?, 'running', 2, NULL)",
  ).run(rootId, caseId, process.pid, childId, caseId, rootId);
  const profile = {
    fidelity: 'full' as const,
    medium: 'written' as const,
    judge_role: 'active' as const,
    evidence_contest: false,
    length: 'standard' as const,
  };
  const root = {
    id: rootId,
    case_id: caseId,
    procedure_id: 'p',
    procedure_version: 1,
    n_runs: 1,
    profile,
    axes: [],
    name: '',
    cost_estimate_usd: 1,
    cost_cap_usd: 2,
    status: 'running' as const,
    started_at: 'now',
    completed_at: null,
    total_spend_usd: 0,
  };
  const pricing = { version: 'token-v1' as const, inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
  const snapshot: StrictV2Snapshot = {
    protocol: 2,
    origin: 'strict-initial-launch',
    engineRevision: 'strict-worker-v1',
    pricing,
    run: {
      version: 1,
      engineRevision: 'strict-worker-v1',
      root,
      children: [{ ...root, id: childId }],
      procedure: {
        id: 'p',
        version: 1,
        label_it: 'test',
        roles: [{ id: 'a', kind: 'judge', selectable: false }],
        phases: [
          {
            id: 'phase',
            medium: 'written',
            visible_in_transcript: true,
            turns: [{ actor: 'a', act: 'plea', when: 'true' }],
          },
        ],
        outcome: { raw: 'ruling' },
      },
      dossier: { id: 'd', case_id: caseId, facts: '', issues: '', timeline: '', finalized: true },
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
      pricing,
    },
  };
  const machine = createMachineState(snapshot.run.procedure, profile, []);
  machine.status = 'running';
  const input = {
    snapshot,
    checkpoints: [
      {
        version: 1 as const,
        childId,
        revision: 1,
        machine: save(machine, 0),
        openTurn: null,
        terminal: null,
      },
    ],
    workerPid: process.pid,
    processIdentity: 'test-process',
    handshakeNonceId: 'nonce',
    operationId: `launch${suffix}`,
    createdAt: 'now',
  };
  return { db, input };
}

export function publishAcceptedActorHistory(
  db: Database.Database,
  input: ReturnType<typeof strictV2InitialFixture>['input'],
  bound?: StrictV2DispatchBound,
): void {
  const rootId = input.snapshot.run.root.id;
  const childId = input.snapshot.run.children[0]!.id;
  const suffix = rootId.slice('root'.length);
  const callId = `call${suffix}`;
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
  const writes = strictV2WorkerWrites({
    db,
    generation: 1,
    processIdentity: 'test-process',
    handshakeNonceId: 'nonce',
  });
  const write = (expectedRevision: number) => ({
    lease: { rootId, epoch: 1 },
    childId,
    expectedRevision,
  });
  const machine = createMachineState(
    input.snapshot.run.procedure,
    input.snapshot.run.root.profile,
    [],
  );
  machine.status = 'running';
  const turn = advanceTurn(machine);
  if (!turn) throw new Error('Missing turn');
  writes.openTurn(
    owner,
    write(1),
    save(machine, 1),
    openStrictTurn(turn, () => 1),
  );
  writes.dispatchActor(owner, write(2), 0, callId, bound);
  writes.actorSucceeded(
    owner,
    write(3),
    0,
    callId,
    { content: 'answer', actType: 'written', isAiGenerated: true },
    {
      id: callId,
      runId: childId,
      provider: input.snapshot.run.provider.provider,
      model: input.snapshot.run.provider.model,
      costUsd:
        (input.snapshot.pricing.inputUsdPerMillion / 1_000_000) *
        (input.snapshot.pricing.policy ? 1 + 4 * Number.EPSILON : 1),
      inputTokens: 1,
      outputTokens: 0,
    },
    true,
  );
  completeTurn(
    machine,
    turn.phase.id,
    turnKey(turn.turn.act, turn.roundIndex ?? undefined),
    'answer',
  );
  writes.checkpointTurn(owner, write(4), save(machine, 1));
  strictV2Write(db, () => {
    const base = {
      rootId,
      generation: 1,
      workerPid: process.pid,
      processIdentity: 'test-process',
      handshakeNonceId: 'nonce',
      createdAt: 'later',
    };
    appendStrictV2Event(
      db,
      { ...base, operationId: `drain${suffix}`, kind: 'drain', arguments: { state: 'drained' } },
      null,
    );
    appendStrictV2Event(
      db,
      { ...base, operationId: `error${suffix}`, kind: 'error', arguments: {} },
      null,
    );
    db.prepare("UPDATE strict_v2_attempts SET state = 'draining' WHERE root_id = ?").run(rootId);
    db.prepare(
      "UPDATE strict_v2_attempts SET state = 'drained', ended_at = 'later' WHERE root_id = ?",
    ).run(rootId);
    db.prepare("UPDATE runs SET status = 'errored' WHERE id = ?").run(rootId);
  });
}
