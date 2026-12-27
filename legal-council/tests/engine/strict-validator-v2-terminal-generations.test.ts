import { describe, expect, it } from 'vitest';
import { advanceTurn, completeTurn, turnKey } from '../../src/engine/state-machine.js';
import { initialStrictV2Replay } from '../../src/engine/strict-validator-v2.js';
import { replayStrictV2Event } from '../../src/engine/strict-validator-v2-replay.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2TerminalGenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { strictSentenza } from '../../src/engine/strict-worker-sentenza.js';
import { save, toMachine } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { strictV2Decode, strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type { ChildCheckpoint } from '../../src/types/run-store.js';
import type { StrictV2Event, StrictV2History } from '../../src/types/strict-v2-history.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

function append(history: StrictV2History, generation: number, event: unknown): void {
  const entry = {
    version: 2,
    rootId: 'root',
    revision: history.journal.length + 1,
    generation,
    operationId: `op-${history.journal.length + 1}`,
    previousSha256: history.journal.at(-1)?.sha256 ?? null,
    event,
  };
  const bytes = strictV2Encode(entry);
  history.journal.push(bytes);
  history.operationReceipts.push({ operationId: entry.operationId, journalSha256: bytes.sha256 });
}

function project(history: StrictV2History): void {
  const state = replayStrictV2Generations(history);
  history.root = {
    id: 'root',
    status: state.status,
    revision: history.journal.length,
    capUsd: state.snapshot.run.root.cost_cap_usd,
    spendUsd: state.costs.reduce((sum, cost) => sum + cost.costUsd, 0),
  };
  history.children = [...state.children.values()].map((checkpoint) => ({
    childId: checkpoint.childId,
    parentId: 'root',
    terminal: checkpoint.terminal !== null,
    checkpoint: strictV2Encode(checkpoint),
  }));
  history.attempts = state.attempts;
  history.calls = state.calls;
  history.costs = state.costs;
  history.transcripts = state.transcripts;
  history.outcomes = state.outcomes;
}

function fixture(): StrictV2History {
  const { db, input } = strictV2InitialFixture();
  db.close();
  const snapshot = input.snapshot;
  snapshot.run.root.cost_cap_usd = 0.000002;
  snapshot.run.root.n_runs = 3;
  snapshot.run.children = ['completed', 'stopped', 'cap'].map((id) => ({
    ...snapshot.run.children[0],
    id,
  }));
  const snapshotBytes = strictV2Encode(snapshot);
  const history: StrictV2History = {
    snapshot: snapshotBytes,
    journal: [],
    operationReceipts: [],
    root: { id: 'root', status: 'running', revision: 0, capUsd: 0.000002, spendUsd: 0 },
    children: [],
    attempts: [],
    calls: [],
    costs: [],
    transcripts: [],
    outcomes: [],
  };
  const state = initialStrictV2Replay(snapshot);
  const add = (generation: number, event: StrictV2Event): void => {
    append(history, generation, event);
    replayStrictV2Event(state, event, generation);
  };
  add(1, {
    type: 'launch',
    snapshotSha256: snapshotBytes.sha256,
    ownerPid: 99,
    processIdentity: 'owner-99',
  });
  const checkpoint = structuredClone(state.children.get('completed')!);
  const machine = toMachine(snapshot.run, checkpoint);
  const turn = advanceTurn(machine)!;
  checkpoint.openTurn = openStrictTurn(turn, () => 1);
  checkpoint.machine = save(machine, 1);
  checkpoint.revision++;
  add(1, {
    type: 'open',
    childId: 'completed',
    preRevision: 1,
    checkpointSha256: strictV2Encode(checkpoint).sha256,
  });
  checkpoint.openTurn.actors[0].progress = { state: 'dispatched', callId: 'call-1' };
  checkpoint.revision++;
  add(1, {
    type: 'dispatch',
    childId: 'completed',
    preRevision: 2,
    actorIndex: 0,
    callId: 'call-1',
    checkpointSha256: strictV2Encode(checkpoint).sha256,
  });
  const result = { content: 'answer', actType: 'written' as const, isAiGenerated: true };
  const cost = {
    id: 'call-1',
    runId: 'completed',
    timestamp: 'now',
    provider: 'openai',
    model: 'm',
    inputTokens: 1,
    outputTokens: 0,
    costUsd: 0.000001,
  };
  const transcript = {
    id: 'strict:call-1',
    run_id: 'completed',
    sequence_number: 1,
    actor: 'a',
    act_type: 'written' as const,
    content: 'answer',
    is_ai_generated: true,
    phase_id: 'phase',
    turn_act: 'plea',
    timestamp: 'now',
  };
  checkpoint.openTurn.actors[0].progress = {
    state: 'succeeded',
    callId: 'call-1',
    result,
    costComplete: true,
  };
  checkpoint.revision++;
  add(1, {
    type: 'success',
    childId: 'completed',
    preRevision: 3,
    actorIndex: 0,
    callId: 'call-1',
    result,
    cost,
    transcript,
    checkpointSha256: strictV2Encode(checkpoint).sha256,
  });
  completeTurn(
    machine,
    turn.phase.id,
    turnKey(turn.turn.act, turn.roundIndex ?? undefined),
    result.content,
  );
  checkpoint.machine = save(machine, 1);
  checkpoint.openTurn = null;
  checkpoint.revision++;
  add(1, {
    type: 'retire',
    childId: 'completed',
    preRevision: 4,
    checkpointSha256: strictV2Encode(checkpoint).sha256,
  });
  if (advanceTurn(machine) !== null) throw new Error('Unexpected turn');
  checkpoint.machine = save(machine, 1);
  checkpoint.terminal = { status: 'completed', sentenza: strictSentenza(machine, 'completed') };
  checkpoint.revision++;
  add(1, {
    type: 'finish',
    childId: 'completed',
    preRevision: 5,
    status: 'completed',
    checkpointSha256: strictV2Encode(checkpoint).sha256,
  });
  add(1, { type: 'drain', ownerPid: 99, processIdentity: 'owner-99', state: 'orphaned' });
  add(1, { type: 'error' });
  append(history, 2, {
    type: 'resume',
    requestId: 'request-2',
    previewToken: 'preview-2',
    approvedCapUsd: 0.000002,
    ownerPid: 100,
    processIdentity: 'owner-100',
  });

  const resumed = replayStrictV2Generations(history);
  const stopped = structuredClone(resumed.children.get('stopped')!);
  const stoppedMachine = toMachine(snapshot.run, stopped);
  stoppedMachine.status = 'stopped';
  stopped.machine = save(stoppedMachine, 0);
  stopped.terminal = { status: 'stopped', sentenza: strictSentenza(stoppedMachine, 'stopped') };
  stopped.revision++;
  append(history, 2, {
    type: 'finish',
    childId: 'stopped',
    preRevision: 1,
    status: 'stopped',
    checkpointSha256: strictV2Encode(stopped).sha256,
  });

  const cap = structuredClone(resumed.children.get('cap')!);
  const capMachine = toMachine(snapshot.run, cap);
  const capTurn = advanceTurn(capMachine)!;
  cap.openTurn = openStrictTurn(capTurn, () => 1);
  cap.machine = save(capMachine, 1);
  cap.revision++;
  append(history, 2, {
    type: 'open',
    childId: 'cap',
    preRevision: 1,
    checkpointSha256: strictV2Encode(cap).sha256,
  });
  cap.openTurn.actors[0].progress = { state: 'dispatched', callId: 'call-2' };
  cap.revision++;
  append(history, 2, {
    type: 'dispatch',
    childId: 'cap',
    preRevision: 2,
    actorIndex: 0,
    callId: 'call-2',
    checkpointSha256: strictV2Encode(cap).sha256,
  });
  cap.openTurn.actors[0].progress = {
    state: 'succeeded',
    callId: 'call-2',
    result,
    costComplete: true,
  };
  cap.revision++;
  append(history, 2, {
    type: 'success',
    childId: 'cap',
    preRevision: 3,
    actorIndex: 0,
    callId: 'call-2',
    result,
    cost: { ...cost, id: 'call-2', runId: 'cap' },
    transcript: { ...transcript, id: 'strict:call-2', run_id: 'cap' },
    checkpointSha256: strictV2Encode(cap).sha256,
  });
  capMachine.status = 'stopped_at_cap';
  completeTurn(
    capMachine,
    capTurn.phase.id,
    turnKey(capTurn.turn.act, capTurn.roundIndex ?? undefined),
    result.content,
  );
  cap.machine = save(capMachine, 1);
  cap.terminal = { status: 'stopped_at_cap', sentenza: strictSentenza(capMachine, 'cap') };
  cap.revision++;
  append(history, 2, {
    type: 'finish',
    childId: 'cap',
    preRevision: 4,
    status: 'stopped_at_cap',
    checkpointSha256: strictV2Encode(cap).sha256,
  });
  append(history, 2, {
    type: 'drain',
    ownerPid: 100,
    processIdentity: 'owner-100',
    state: 'drained',
  });
  project(history);
  return history;
}

type MutableEntry = {
  revision: number;
  previousSha256: string | null;
  event: { type: string; state?: string; status?: string };
};

function rewrite(
  history: StrictV2History,
  index: number,
  change: (entry: MutableEntry) => void,
): void {
  for (let current = index; current < history.journal.length; current++) {
    const entry = strictV2Decode(history.journal[current]) as MutableEntry;
    if (current === index) change(entry);
    entry.previousSha256 = current ? history.journal[current - 1].sha256 : null;
    history.journal[current] = strictV2Encode(entry);
    history.operationReceipts[current].journalSha256 = history.journal[current].sha256;
  }
}

describe('terminal strict v2 generation replay', () => {
  it('enforces preview, active and in-flight boundaries across a resumed generation', () => {
    const complete = fixture();
    const prefix = (length: number): StrictV2History => {
      const history = structuredClone(complete);
      history.journal.splice(length);
      history.operationReceipts.splice(length);
      project(history);
      return history;
    };
    const preview = prefix(8);
    const active = prefix(9);
    const open = prefix(11);
    const dispatched = prefix(12);
    const settled = prefix(13);
    const modes = ['preview', 'active', 'in-flight'] as const;
    const expected = [
      [preview, [true, false, false]],
      [active, [false, true, false]],
      [open, [false, true, false]],
      [dispatched, [false, false, true]],
      [settled, [false, true, false]],
      [complete, [false, false, false]],
    ] as const;
    for (const [history, results] of expected) {
      expect(
        modes.map((mode) => validateStrictV2GenerationPolicy(history, binding, { mode }).ok),
      ).toEqual(results);
    }
    expect(validateStrictV2GenerationPolicy(dispatched, binding, { mode: 'in-flight' })).toEqual({
      ok: true,
      spendUsd: 0.000001,
    });
    expect(
      validateStrictV2GenerationPolicy(
        dispatched,
        { ...binding, credentialScope: 'wrong' },
        {
          mode: 'in-flight',
        },
      ).ok,
    ).toBe(false);
  });

  it('rejects an uncertain dispatch and a dispatch that is not the latest event', () => {
    const dispatched = fixture();
    dispatched.journal.splice(12);
    dispatched.operationReceipts.splice(12);
    const uncertain = structuredClone(dispatched);
    const state = replayStrictV2Generations(uncertain);
    const checkpoint = structuredClone(state.children.get('cap')!);
    checkpoint.openTurn!.actors[0].progress = {
      state: 'uncertain',
      callId: 'call-2',
      error: 'ambiguous',
    };
    checkpoint.revision++;
    append(uncertain, 2, {
      type: 'failure',
      childId: 'cap',
      preRevision: checkpoint.revision - 1,
      actorIndex: 0,
      callId: 'call-2',
      error: 'ambiguous',
      cost: null,
      checkpointSha256: strictV2Encode(checkpoint).sha256,
    });
    project(uncertain);
    expect(validateStrictV2GenerationPolicy(uncertain, binding, { mode: 'active' }).ok).toBe(false);
    expect(validateStrictV2GenerationPolicy(uncertain, binding, { mode: 'in-flight' }).ok).toBe(
      false,
    );
    append(dispatched, 2, {
      type: 'drain',
      ownerPid: 100,
      processIdentity: 'owner-100',
      state: 'orphaned',
    });
    project(dispatched);
    expect(validateStrictV2GenerationPolicy(dispatched, binding, { mode: 'in-flight' }).ok).toBe(
      false,
    );
  });

  it('verifies mixed terminal outcomes across generations without authorizing settlement', () => {
    const history = fixture();
    const state = verifyStrictV2TerminalGenerationHistory(history, binding);
    expect(state.attempts.map((attempt) => attempt.state)).toEqual(['orphaned', 'drained']);
    expect([...state.children.values()].map((child) => child.terminal?.status)).toEqual([
      'completed',
      'stopped',
      'stopped_at_cap',
    ]);
    expect(state.calls.map((call) => call.generation)).toEqual([1, 2]);
    expect(state.costs.reduce((sum, cost) => sum + cost.costUsd, 0)).toBe(0.000002);
  });

  it.each(['active', 'orphaned', 'errored', 'unfinished', 'dispatched'] as const)(
    'rejects %s terminal evidence',
    (kind) => {
      const history = fixture();
      if (kind === 'active') {
        history.journal.pop();
        history.operationReceipts.pop();
      } else if (kind === 'orphaned') {
        rewrite(history, history.journal.length - 1, (entry) => {
          entry.event.state = 'orphaned';
        });
      } else if (kind === 'errored') {
        append(history, 2, { type: 'error' });
      } else if (kind === 'unfinished') {
        history.journal.splice(9, 1);
        history.operationReceipts.splice(9, 1);
        for (let index = 9; index < history.journal.length; index++) {
          rewrite(history, index, (entry) => {
            entry.revision = index + 1;
          });
        }
      } else {
        history.journal.splice(12);
        history.operationReceipts.splice(12);
        append(history, 2, {
          type: 'drain',
          ownerPid: 100,
          processIdentity: 'owner-100',
          state: 'drained',
        });
      }
      project(history);
      expect(() => verifyStrictV2TerminalGenerationHistory(history, binding)).toThrow();
    },
  );

  it.each([
    'uncertain call',
    'uncertain actor',
    'outcome',
    'cost',
    'transcript',
    'attempt',
    'receipt',
    'root',
  ] as const)('rejects inconsistent %s projection', (kind) => {
    const history = fixture();
    if (kind === 'uncertain call') (history.calls[1] as { state: string }).state = 'uncertain';
    if (kind === 'uncertain actor') {
      const child = history.children.find((entry) => entry.childId === 'cap')!;
      const checkpoint = strictV2Decode(child.checkpoint) as ChildCheckpoint;
      checkpoint.openTurn!.actors[0].progress = {
        state: 'uncertain',
        callId: 'call-2',
        error: 'unknown',
      };
      child.checkpoint = strictV2Encode(checkpoint);
    }
    if (kind === 'outcome') history.outcomes[0].dispositivo = 'forged';
    if (kind === 'cost') history.costs[0].costUsd = 0;
    if (kind === 'transcript') history.transcripts[0].content = 'forged';
    if (kind === 'attempt') history.attempts[1].state = 'active';
    if (kind === 'receipt') history.operationReceipts.pop();
    if (kind === 'root') history.root.spendUsd = 0;
    expect(() => verifyStrictV2TerminalGenerationHistory(history, binding)).toThrow();
  });

  it('rejects a rehashed cap finish before the replayed spend reaches the cap', () => {
    const history = fixture();
    rewrite(history, 9, (entry) => {
      entry.event.status = 'stopped_at_cap';
    });
    expect(() => verifyStrictV2TerminalGenerationHistory(history, binding)).toThrow();
    expect(() =>
      verifyStrictV2TerminalGenerationHistory(fixture(), { ...binding, credentialScope: 'other' }),
    ).toThrow();
  });
});
