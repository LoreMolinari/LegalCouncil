import { describe, expect, it } from 'vitest';
import {
  advanceTurn,
  completeTurn,
  createMachineState,
  turnKey,
} from '../../src/engine/state-machine.js';
import { strictSentenza } from '../../src/engine/strict-worker-sentenza.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import {
  validateStrictV2ActiveHistory,
  validateStrictV2History,
  validateStrictV2TerminalHistory,
} from '../../src/engine/strict-validator-v2.js';
import { strictV2Decode, strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type { ChildCheckpoint } from '../../src/types/run-store.js';
import type {
  StrictV2Event,
  StrictV2History,
  StrictV2JournalEntry,
  StrictV2Snapshot,
} from '../../src/types/strict-v2-history.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

function fixture(
  childCount = 1,
  status: 'completed' | 'stopped' | 'stopped_at_cap' = 'completed',
): StrictV2History {
  const { db, input } = strictV2InitialFixture();
  db.close();
  const snapshot = input.snapshot;
  if (status === 'stopped_at_cap') snapshot.run.root.cost_cap_usd = 0.000001;
  snapshot.run.root.n_runs = childCount;
  snapshot.run.children = Array.from({ length: childCount }, (_, index) => ({
    ...snapshot.run.children[0],
    id: `child-${index}`,
  }));
  const snapshotBytes = strictV2Encode(snapshot);
  const history: StrictV2History = {
    snapshot: snapshotBytes,
    journal: [],
    operationReceipts: [],
    root: {
      id: 'root',
      status: 'running',
      revision: 0,
      capUsd: snapshot.run.root.cost_cap_usd,
      spendUsd: 0,
    },
    children: [],
    attempts: [
      { rootId: 'root', generation: 1, ownerPid: 99, processIdentity: 'boot:99', state: 'drained' },
    ],
    calls: [],
    costs: [],
    transcripts: [],
    outcomes: [],
  };
  const add = (event: StrictV2Event): void => {
    const entry: StrictV2JournalEntry = {
      version: 2,
      rootId: 'root',
      revision: history.journal.length + 1,
      generation: 1,
      operationId: `op-${history.journal.length + 1}`,
      previousSha256: history.journal.at(-1)?.sha256 ?? null,
      event,
    };
    const bytes = strictV2Encode(entry);
    history.journal.push(bytes);
    history.operationReceipts.push({ operationId: entry.operationId, journalSha256: bytes.sha256 });
    history.root.revision++;
  };
  add({
    type: 'launch',
    snapshotSha256: snapshotBytes.sha256,
    ownerPid: 99,
    processIdentity: 'boot:99',
  });
  for (const config of snapshot.run.children) {
    const machine = createMachineState(snapshot.run.procedure, config.profile, config.axes);
    machine.status = 'running';
    const checkpoint: ChildCheckpoint = {
      version: 1,
      childId: config.id,
      revision: 1,
      machine: save(machine, 0),
      openTurn: null,
      terminal: null,
    };
    const turn = advanceTurn(machine);
    if (!turn) throw new Error('Missing turn');
    checkpoint.openTurn = openStrictTurn(turn, () => 1);
    checkpoint.machine = save(machine, 1);
    checkpoint.revision++;
    add({
      type: 'open',
      childId: config.id,
      preRevision: 1,
      checkpointSha256: strictV2Encode(checkpoint).sha256,
    });
    const callId = `call-${config.id}`;
    checkpoint.openTurn.actors[0].progress = { state: 'dispatched', callId };
    checkpoint.revision++;
    add({
      type: 'dispatch',
      childId: config.id,
      preRevision: 2,
      actorIndex: 0,
      callId,
      checkpointSha256: strictV2Encode(checkpoint).sha256,
    });
    const result = { content: 'answer', actType: 'written' as const, isAiGenerated: true };
    checkpoint.openTurn.actors[0].progress = {
      state: 'succeeded',
      callId,
      result,
      costComplete: true,
    };
    checkpoint.revision++;
    const cost = {
      id: callId,
      runId: config.id,
      timestamp: 'now',
      provider: 'openai',
      model: 'm',
      inputTokens: 1,
      outputTokens: 0,
      costUsd: 0.000001,
    };
    const transcript = {
      id: `strict:${callId}`,
      run_id: config.id,
      sequence_number: 1,
      actor: 'a',
      act_type: 'written' as const,
      content: 'answer',
      is_ai_generated: true,
      phase_id: 'phase',
      turn_act: 'plea',
      timestamp: 'now',
    };
    add({
      type: 'success',
      childId: config.id,
      preRevision: 3,
      actorIndex: 0,
      callId,
      result,
      cost,
      transcript,
      checkpointSha256: strictV2Encode(checkpoint).sha256,
    });
    history.calls.push({
      rootId: 'root',
      generation: 1,
      childId: config.id,
      turnOrdinal: 1,
      actorIndex: 0,
      callId,
      state: 'committed',
    });
    history.costs.push(cost);
    history.transcripts.push(transcript);
    history.root.spendUsd += cost.costUsd;
    completeTurn(
      machine,
      turn.phase.id,
      turnKey(turn.turn.act, turn.roundIndex ?? undefined),
      'answer',
    );
    checkpoint.machine = save(machine, 1);
    checkpoint.openTurn = null;
    checkpoint.revision++;
    add({
      type: 'retire',
      childId: config.id,
      preRevision: 4,
      checkpointSha256: strictV2Encode(checkpoint).sha256,
    });
    if (status === 'completed') {
      if (advanceTurn(machine) !== null) throw new Error('Unexpected turn');
    } else {
      machine.status = status;
    }
    checkpoint.machine = save(machine, 1);
    checkpoint.terminal = { status, sentenza: strictSentenza(machine, config.id) };
    checkpoint.revision++;
    add({
      type: 'finish',
      childId: config.id,
      preRevision: 5,
      status,
      checkpointSha256: strictV2Encode(checkpoint).sha256,
    });
    history.children.push({
      childId: config.id,
      parentId: 'root',
      terminal: true,
      checkpoint: strictV2Encode(checkpoint),
    });
    history.outcomes.push(checkpoint.terminal.sentenza);
  }
  add({ type: 'drain', ownerPid: 99, processIdentity: 'boot:99', state: 'drained' });
  return history;
}

function rewrite(
  history: StrictV2History,
  index: number,
  change: (entry: StrictV2JournalEntry) => void,
): void {
  for (let current = index; current < history.journal.length; current++) {
    const entry = strictV2Decode(history.journal[current]) as StrictV2JournalEntry;
    if (current === index) change(entry);
    entry.previousSha256 = current ? history.journal[current - 1].sha256 : null;
    history.journal[current] = strictV2Encode(entry);
    history.operationReceipts[current].journalSha256 = history.journal[current].sha256;
  }
}

describe('isolated strict v2 terminal semantic replay', () => {
  it.each([1, 2])(
    'accepts %s completed children and a drained generation only in terminal mode',
    (count) => {
      const history = fixture(count);
      expect(validateStrictV2TerminalHistory(history, binding)).toMatchObject({
        ok: true,
        spendUsd: count * 0.000001,
      });
      expect(validateStrictV2History(history, binding).ok).toBe(false);
      expect(validateStrictV2ActiveHistory(history, binding).ok).toBe(false);
    },
  );

  it('keeps active and diagnostic modes separate from terminal mode', () => {
    const active = fixture();
    active.journal.pop();
    active.operationReceipts.pop();
    active.root.revision--;
    active.attempts[0].state = 'active';
    expect(validateStrictV2ActiveHistory(active, binding).ok).toBe(true);
    expect(validateStrictV2TerminalHistory(active, binding).ok).toBe(false);
    const diagnostic = fixture();
    diagnostic.root.status = 'errored';
    const last = diagnostic.journal.at(-1)!;
    const entry: StrictV2JournalEntry = {
      version: 2,
      rootId: 'root',
      revision: diagnostic.journal.length + 1,
      generation: 1,
      operationId: 'error',
      previousSha256: last.sha256,
      event: { type: 'error' },
    };
    diagnostic.journal.push(strictV2Encode(entry));
    diagnostic.operationReceipts.push({
      operationId: 'error',
      journalSha256: diagnostic.journal.at(-1)!.sha256,
    });
    diagnostic.root.revision++;
    expect(validateStrictV2TerminalHistory(diagnostic, binding).ok).toBe(false);
  });

  it('rejects orphaned, inconsistent or later-generation drain evidence', () => {
    const orphaned = fixture();
    orphaned.attempts[0].state = 'orphaned';
    rewrite(orphaned, orphaned.journal.length - 1, (entry) => {
      if (entry.event.type !== 'drain') throw new Error('Expected drain');
      entry.event.state = 'orphaned';
    });
    expect(validateStrictV2TerminalHistory(orphaned, binding).ok).toBe(false);
    const mismatched = fixture();
    mismatched.attempts[0].state = 'active';
    expect(validateStrictV2TerminalHistory(mismatched, binding).ok).toBe(false);
    const generation = fixture();
    rewrite(generation, generation.journal.length - 1, (entry) => {
      entry.generation = 2;
    });
    expect(validateStrictV2TerminalHistory(generation, binding).ok).toBe(false);
  });

  it.each(['stopped', 'stopped_at_cap'] as const)(
    'accepts a semantically valid %s child only in terminal mode',
    (status) => {
      const history = fixture(1, status);
      expect(validateStrictV2TerminalHistory(history, binding).ok).toBe(true);
      expect(validateStrictV2History(history, binding).ok).toBe(false);
      expect(validateStrictV2ActiveHistory(history, binding).ok).toBe(false);
    },
  );

  it('rejects a cap outcome when replayed spend is below the cap', () => {
    const history = fixture(1, 'stopped');
    rewrite(history, 5, (entry) => {
      if (entry.event.type !== 'finish') throw new Error('Expected finish');
      entry.event.status = 'stopped_at_cap';
    });
    expect(validateStrictV2TerminalHistory(history, binding).ok).toBe(false);
  });

  it('rejects an unfinished child', () => {
    const stopped = fixture(1, 'stopped');
    const active = structuredClone(stopped);
    active.journal.pop();
    active.operationReceipts.pop();
    active.root.revision--;
    active.attempts[0].state = 'active';
    expect(validateStrictV2ActiveHistory(active, binding).ok).toBe(true);
    expect(validateStrictV2TerminalHistory(stopped, binding).ok).toBe(true);

    const unfinished = fixture();
    const checkpoint = strictV2Decode(unfinished.children[0].checkpoint) as ChildCheckpoint;
    checkpoint.revision--;
    checkpoint.terminal = null;
    const snapshot = strictV2Decode(unfinished.snapshot) as StrictV2Snapshot;
    const machine = createMachineState(
      snapshot.run.procedure,
      snapshot.run.children[0].profile,
      snapshot.run.children[0].axes,
    );
    machine.status = 'running';
    const turn = advanceTurn(machine);
    if (!turn) throw new Error('Missing turn');
    completeTurn(
      machine,
      turn.phase.id,
      turnKey(turn.turn.act, turn.roundIndex ?? undefined),
      'answer',
    );
    checkpoint.machine = save(machine, 1);
    unfinished.children[0].terminal = false;
    unfinished.children[0].checkpoint = strictV2Encode(checkpoint);
    unfinished.outcomes = [];
    unfinished.journal.splice(5, 1);
    unfinished.operationReceipts.splice(5, 1);
    unfinished.root.revision--;
    rewrite(unfinished, 5, (entry) => {
      entry.revision--;
    });
    expect(validateStrictV2TerminalHistory(unfinished, binding).ok).toBe(false);
    const diagnostic = structuredClone(unfinished);
    const entry: StrictV2JournalEntry = {
      version: 2,
      rootId: 'root',
      revision: diagnostic.journal.length + 1,
      generation: 1,
      operationId: 'error',
      previousSha256: diagnostic.journal.at(-1)!.sha256,
      event: { type: 'error' },
    };
    diagnostic.journal.push(strictV2Encode(entry));
    diagnostic.operationReceipts.push({
      operationId: 'error',
      journalSha256: diagnostic.journal.at(-1)!.sha256,
    });
    diagnostic.root.revision++;
    diagnostic.root.status = 'errored';
    expect(validateStrictV2History(diagnostic, binding).ok).toBe(true);
  });

  it('rejects altered outcomes, checkpoints, receipts, calls, costs and transcripts', () => {
    const changes: Array<(history: StrictV2History) => void> = [
      (history) => {
        history.outcomes[0].dispositivo = 'forged';
      },
      (history) => {
        history.children[0].terminal = false;
      },
      (history) => {
        history.children[0].checkpoint.sha256 = '0'.repeat(64);
      },
      (history) => {
        history.operationReceipts.pop();
      },
      (history) => {
        history.calls[0].state = 'dispatched';
      },
      (history) => {
        history.costs[0].costUsd = 0;
      },
      (history) => {
        history.transcripts[0].content = 'forged';
      },
      (history) => {
        history.root.spendUsd = 0;
      },
    ];
    for (const change of changes) {
      const history = fixture();
      change(history);
      expect(validateStrictV2TerminalHistory(history, binding).ok).toBe(false);
    }
  });

  it('rejects a rehashed completion before the state machine finishes', () => {
    const history = fixture();
    rewrite(history, 5, (entry) => {
      if (entry.event.type !== 'finish') throw new Error('Expected finish');
      entry.event.preRevision = 1;
    });
    expect(validateStrictV2TerminalHistory(history, binding).ok).toBe(false);
    expect(
      validateStrictV2TerminalHistory(fixture(), { ...binding, credentialScope: 'other' }).ok,
    ).toBe(false);
  });
});
