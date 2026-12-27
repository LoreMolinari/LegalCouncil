import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { adaptVerifiedStrictV2History } from '../../src/db/strict-v2-adapter-validated.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import { replayStrictV2Generations } from '../../src/engine/strict-validator-v2-generations.js';
import { advanceTurn, completeTurn, turnKey } from '../../src/engine/state-machine.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { save, toMachine } from '../../src/engine/strict-worker-state.js';
import { strictV2Decode, strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type { StrictV2History, StrictV2JournalEntry } from '../../src/types/strict-v2-history.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from '../db/strict-v2-accepted-fixture.js';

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

function resumeEvent(requestId: string, ownerPid: number) {
  return {
    type: 'resume',
    requestId,
    previewToken: `preview-${requestId}`,
    approvedCapUsd: 2,
    ownerPid,
    processIdentity: `owner-${ownerPid}`,
  };
}

function replay(history: StrictV2History) {
  return replayStrictV2Generations(history);
}

function persistedFixture(): StrictV2History {
  const dir = mkdtempSync(join(tmpdir(), 'strict-v2-generations-'));
  const path = join(dir, 'history.db');
  const { db, input } = strictV2InitialFixture(path);
  try {
    publishAcceptedActorHistory(db, input);
    db.close();
    const reopened = new Database(path);
    try {
      return adaptVerifiedStrictV2History(reopened, 'root');
    } finally {
      reopened.close();
    }
  } finally {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function rewrite(
  history: StrictV2History,
  index: number,
  change: (entry: Record<string, unknown>) => void,
): void {
  for (let current = index; current < history.journal.length; current++) {
    const entry = strictV2Decode(history.journal[current]) as Record<string, unknown>;
    if (current === index) change(entry);
    entry.previousSha256 = current === 0 ? null : history.journal[current - 1].sha256;
    history.journal[current] = strictV2Encode(entry);
    history.operationReceipts[current].journalSha256 = history.journal[current].sha256;
  }
}

describe('experimental strict v2 generation replay', () => {
  it('replays admission before binding and only dispatches after binding', () => {
    const history = persistedFixture();
    append(history, 2, {
      type: 'resume_admitted',
      requestId: 'request-2',
      previewToken: 'preview-2',
      approvedCapUsd: 2,
    });
    expect(replay(history).attempts.at(-1)).toEqual({
      rootId: 'root',
      generation: 2,
      ownerPid: null,
      processIdentity: null,
      state: 'unbound',
    });
    const beforeBinding = structuredClone(history);
    append(beforeBinding, 2, { type: 'error' });
    expect(() => replay(beforeBinding)).toThrow();
    const workerBeforeBinding = structuredClone(history);
    append(workerBeforeBinding, 2, {
      type: 'drain',
      ownerPid: 102,
      processIdentity: 'owner-102',
      state: 'drained',
    });
    expect(() => replay(workerBeforeBinding)).toThrow();
    append(history, 2, { type: 'resume_bound', ownerPid: 102, processIdentity: 'owner-102' });
    expect(replay(history).attempts.at(-1)).toMatchObject({
      ownerPid: 102,
      processIdentity: 'owner-102',
      state: 'active',
    });
    append(history, 2, { type: 'resume_bound', ownerPid: 103, processIdentity: 'owner-103' });
    expect(() => replay(history)).toThrow();
  });

  it('fences a late binding after abandonment and permits a new admission', () => {
    const history = persistedFixture();
    const admission = {
      type: 'resume_admitted',
      requestId: 'request-2',
      previewToken: 'preview-2',
      approvedCapUsd: 2,
    };
    append(history, 2, admission);
    append(history, 2, { type: 'resume_abandoned' });
    expect(replay(history).attempts.at(-1)?.state).toBe('abandoned');
    const lateBinding = structuredClone(history);
    append(lateBinding, 2, { type: 'resume_bound', ownerPid: 102, processIdentity: 'owner-102' });
    expect(() => replay(lateBinding)).toThrow();
    append(history, 3, { ...admission, requestId: 'request-3' });
    expect(replay(history).attempts.at(-1)).toMatchObject({ generation: 3, state: 'unbound' });
    append(history, 2, { type: 'resume_bound', ownerPid: 102, processIdentity: 'owner-102' });
    expect(() => replay(history)).toThrow();
  });

  it.each([
    ['invalid pid', { type: 'resume_bound', ownerPid: 0, processIdentity: 'owner' }],
    ['invalid identity', { type: 'resume_bound', ownerPid: 102, processIdentity: '' }],
    ['extra field', { type: 'resume_abandoned', reason: 'unknown' }],
  ])('rejects %s on an unbound attempt', (_label, event) => {
    const history = persistedFixture();
    append(history, 2, {
      type: 'resume_admitted',
      requestId: 'request-2',
      previewToken: 'preview-2',
      approvedCapUsd: 2,
    });
    append(history, 2, event);
    expect(() => replay(history)).toThrow();
  });

  it('replays a resume from a drained running root without inventing an error', () => {
    const history = persistedFixture();
    history.journal.pop();
    history.operationReceipts.pop();
    history.root.revision--;
    history.root.status = 'running';
    expect(validateStrictV2History(history, binding).ok).toBe(true);
    expect(replay(history).status).toBe('running');
    append(history, 2, resumeEvent('request-2', 102));
    const state = replay(history);
    expect(state.status).toBe('running');
    expect(state.attempts.map((attempt) => attempt.state)).toEqual(['drained', 'active']);
  });

  it('rejects resuming a running orphaned root', () => {
    const history = persistedFixture();
    history.journal.pop();
    history.operationReceipts.pop();
    history.root.revision--;
    history.root.status = 'running';
    history.attempts[0].state = 'orphaned';
    rewrite(history, history.journal.length - 1, (entry) => {
      (entry.event as { state: string }).state = 'orphaned';
    });
    expect(validateStrictV2History(history, binding).ok).toBe(false);
    append(history, 2, resumeEvent('request-2', 102));
    expect(() => replay(history)).toThrow();
  });

  it('continues a reopened persisted prefix across two semantic resumes without authorizing it', () => {
    const history = persistedFixture();
    expect(validateStrictV2History(history, binding).ok).toBe(true);
    append(history, 2, resumeEvent('request-2', 102));
    append(history, 2, {
      type: 'drain',
      ownerPid: 102,
      processIdentity: 'owner-102',
      state: 'drained',
    });
    append(history, 2, { type: 'error' });
    append(history, 3, resumeEvent('request-3', 103));
    append(history, 3, {
      type: 'drain',
      ownerPid: 103,
      processIdentity: 'owner-103',
      state: 'orphaned',
    });
    append(history, 3, { type: 'error' });
    const state = replay(history);
    expect(state.attempts.map(({ generation, state: status }) => [generation, status])).toEqual([
      [1, 'drained'],
      [2, 'drained'],
      [3, 'orphaned'],
    ]);
    expect(state.calls).toEqual(history.calls);
    expect(state.costs).toEqual(history.costs);
    expect(state.transcripts).toEqual(history.transcripts);
    expect(state.children.get('child')).toEqual(strictV2Decode(history.children[0].checkpoint));
    expect(validateStrictV2History(history, binding).ok).toBe(false);
  });

  it.each([
    ['skipped generation', 3, resumeEvent('request', 102)],
    ['stale generation', 1, resumeEvent('request', 102)],
    ['wrong cap', 2, { ...resumeEvent('request', 102), approvedCapUsd: 3 }],
    ['missing preview', 2, { ...resumeEvent('request', 102), previewToken: '' }],
    ['extra field', 2, { ...resumeEvent('request', 102), accepted: true }],
  ])('rejects %s', (_label, generation, event) => {
    const history = persistedFixture();
    append(history, generation as number, event);
    expect(() => replay(history)).toThrow();
  });

  it('rejects stale worker events and reused approval request IDs', () => {
    const history = persistedFixture();
    append(history, 2, resumeEvent('request', 102));
    const stale = structuredClone(history);
    append(stale, 1, { type: 'error' });
    expect(() => replay(stale)).toThrow();
    append(history, 2, {
      type: 'drain',
      ownerPid: 102,
      processIdentity: 'owner-102',
      state: 'drained',
    });
    append(history, 2, { type: 'error' });
    append(history, 3, resumeEvent('request', 103));
    expect(() => replay(history)).toThrow();
  });

  it('rejects resumption after an unsettled dispatch even if later evidence is rehashed', () => {
    const history = persistedFixture();
    history.journal.splice(3);
    history.operationReceipts.splice(3);
    const launch = strictV2Decode(history.journal[0]) as StrictV2JournalEntry;
    if (launch.event.type !== 'launch') throw new Error('Expected launch');
    append(history, 1, {
      type: 'drain',
      ownerPid: launch.event.ownerPid,
      processIdentity: launch.event.processIdentity,
      state: 'orphaned',
    });
    append(history, 1, { type: 'error' });
    append(history, 2, resumeEvent('request', 102));
    expect(() => replay(history)).toThrow();
  });

  it('continues an unfinished persisted child with a costed actor in generation two', () => {
    const history = persistedFixture();
    const { db, input } = strictV2InitialFixture();
    input.snapshot.run.procedure.phases[0].turns.push({
      actor: 'a',
      act: 'second',
      when: 'true',
    });
    let extended: StrictV2History;
    try {
      publishAcceptedActorHistory(db, input);
      extended = adaptVerifiedStrictV2History(db, 'root');
    } finally {
      db.close();
    }
    Object.assign(history, extended);
    append(history, 2, resumeEvent('request', 102));
    const state = replay(history);
    const checkpoint = state.children.get('child')!;
    const machine = toMachine(state.snapshot.run, checkpoint);
    const turn = advanceTurn(machine)!;
    checkpoint.openTurn = openStrictTurn(turn, () => 2);
    checkpoint.machine = save(machine, 2);
    checkpoint.revision++;
    append(history, 2, {
      type: 'open',
      childId: 'child',
      preRevision: checkpoint.revision - 1,
      checkpointSha256: strictV2Encode(checkpoint).sha256,
    });
    checkpoint.openTurn.actors[0].progress = { state: 'dispatched', callId: 'call-2' };
    checkpoint.revision++;
    append(history, 2, {
      type: 'dispatch',
      childId: 'child',
      preRevision: checkpoint.revision - 1,
      actorIndex: 0,
      callId: 'call-2',
      checkpointSha256: strictV2Encode(checkpoint).sha256,
    });
    const result = { content: 'second answer', actType: 'written', isAiGenerated: true };
    const cost = {
      id: 'call-2',
      runId: 'child',
      timestamp: 'later',
      provider: 'openai',
      model: 'm',
      inputTokens: 2,
      outputTokens: 1,
      costUsd: 0.000003,
    };
    const transcript = {
      id: 'strict:call-2',
      run_id: 'child',
      sequence_number: 2,
      actor: 'a',
      act_type: 'written',
      content: result.content,
      is_ai_generated: true,
      phase_id: turn.phase.id,
      turn_act: turn.turn.act,
      timestamp: cost.timestamp,
    };
    checkpoint.openTurn.actors[0].progress = {
      state: 'succeeded',
      callId: 'call-2',
      result: { ...result, actType: 'written' },
      costComplete: true,
    };
    checkpoint.revision++;
    append(history, 2, {
      type: 'success',
      childId: 'child',
      preRevision: checkpoint.revision - 1,
      actorIndex: 0,
      callId: 'call-2',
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
    checkpoint.machine = save(machine, 2);
    checkpoint.openTurn = null;
    checkpoint.revision++;
    append(history, 2, {
      type: 'retire',
      childId: 'child',
      preRevision: checkpoint.revision - 1,
      checkpointSha256: strictV2Encode(checkpoint).sha256,
    });
    const completed = replay(history);
    expect(completed.calls.map(({ generation, state: status }) => [generation, status])).toEqual([
      [1, 'committed'],
      [2, 'committed'],
    ]);
    expect(completed.costs).toEqual([...history.costs, cost]);
    expect(completed.transcripts).toEqual([...history.transcripts, transcript]);
    expect(completed.children.get('child')).toEqual(checkpoint);
    const stale = structuredClone(history);
    rewrite(stale, history.journal.length - 2, (entry) => {
      entry.generation = 1;
    });
    expect(() => replay(stale)).toThrow();
    const malformedCost = structuredClone(history);
    rewrite(malformedCost, history.journal.length - 2, (entry) => {
      const event = entry.event as { cost: { costUsd: number } };
      event.cost.costUsd = 0;
    });
    expect(() => replay(malformedCost)).toThrow();
  });

  it('rejects altered historical generations despite recomputing the semantic chain', () => {
    const history = persistedFixture();
    append(history, 2, resumeEvent('request', 102));
    rewrite(history, 1, (entry) => {
      entry.generation = 2;
    });
    expect(() => replay(history)).toThrow();
  });
});
