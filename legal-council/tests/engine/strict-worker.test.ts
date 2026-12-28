import { describe, expect, it, vi, afterEach } from 'vitest';
import { workerIdentity, workerWrites } from './strict-worker-fixture.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { loadBundledProcedures } from '../../src/engine/procedure-loader.js';
import { strictSentenza } from '../../src/engine/strict-worker-sentenza.js';
import {
  runStrictWorker,
  STRICT_ENGINE_REVISION,
  type StrictTrustedService,
  type StrictTransportResult,
  type StrictWorkerOptions,
  type StrictWorkerResult,
} from '../../src/engine/strict-worker.js';
import { clearDraining } from '../../src/engine/strict-worker-transport.js';
import { StrictRequestUnpriced } from '../../src/engine/strict-worker-contract.js';
import { PricingDayChanged } from '../../src/types/pricing-day.js';

// Reset the global draining flag between tests so each test starts clean.
afterEach(() => clearDraining());
import type {
  ActorResult,
  ChildCheckpoint,
  ChildTerminal,
  CostRecord,
  Lease,
  LoadedRun,
  MachineCheckpoint,
  OpenTurn,
  RunSnapshot,
  RunStore,
  Write,
} from '../../src/types/run-store.js';
import type { CostEvent, RunConfig, TranscriptEntry } from '../../src/types/engine.js';
import type { AgentCallParams, AgentCallResult } from '../../src/engine/providers/types.js';
import { createHash } from 'node:crypto';

const lease: Lease = { rootId: 'root', epoch: 1 };
function fixture(): LoadedRun {
  const root: RunConfig = {
    id: 'root',
    case_id: 'case',
    procedure_id: 'proc',
    procedure_version: 1,
    n_runs: 1,
    profile: {
      fidelity: 'full',
      medium: 'written',
      judge_role: 'active',
      evidence_contest: true,
      length: 'standard',
    },
    axes: [],
    name: 'test',
    cost_estimate_usd: 1,
    cost_cap_usd: 10,
    status: 'running',
    started_at: null,
    completed_at: null,
    total_spend_usd: 0,
  };
  const child = { ...root, id: 'child' };
  const snapshot: RunSnapshot = {
    version: 1,
    engineRevision: STRICT_ENGINE_REVISION,
    root,
    children: [child],
    procedure: {
      id: 'proc',
      version: 1,
      label_it: 'test',
      roles: ['a', 'b'].map((id) => ({ id, kind: 'judge', selectable: true })),
      phases: [
        {
          id: 'hidden',
          medium: 'written',
          visible_in_transcript: false,
          turns: [{ actor: 'a', act: 'secret' }],
        },
        { id: 'ruling', medium: 'ruling', turns: [{ actor: ['a', 'b'], act: 'decision' }] },
      ],
      outcome: { raw: 'x' },
    },
    dossier: {
      id: 'd',
      case_id: 'case',
      facts: 'facts',
      issues: '',
      timeline: '',
      finalized: true,
    },
    provider: {
      provider: 'openai',
      baseUrl: 'https://example.test',
      model: 'model',
      maxTokens: 100,
      maxTokensField: 'max_tokens',
      temperature: null,
      stream: false,
      streamUsage: false,
      timeoutMs: 1000,
      extraBody: {},
      credentialScope: 'scope',
    },
    pricing: {},
  };
  const state = createMachineState(snapshot.procedure, child.profile, child.axes);
  const cp: ChildCheckpoint = {
    version: 1,
    childId: child.id,
    revision: 0,
    machine: {
      position: state.position,
      status: 'running',
      turnResults: state.turnResults,
      phaseSummary: state.phaseSummary,
      error: null,
      turnsTaken: 0,
    },
    openTurn: null,
    terminal: null,
  };
  return { snapshot, children: [cp], recordedSpendUsd: 0 };
}

class FakeStore implements RunStore {
  view = fixture();
  transcript: TranscriptEntry[] = [];
  costs: CostRecord[] = [];
  results: Array<{ callId: string; result: ActorResult; visible: boolean }> = [];
  callIds: string[] = [];
  operations: string[] = [];
  throwAfter: string | null = null;
  createSnapshot(): void {
    throw new Error('not used');
  }
  load(): LoadedRun {
    return structuredClone(this.view);
  }
  private change(write: Write, op: string, fn: (cp: ChildCheckpoint) => void): ChildCheckpoint {
    expect(write.lease).toEqual(lease);
    const cp = this.view.children.find((c) => c.childId === write.childId)!;
    expect(write.expectedRevision).toBe(cp.revision);
    fn(cp);
    cp.revision++;
    this.operations.push(op);
    if (this.throwAfter === op) throw new Error('lost acknowledgement');
    return structuredClone(cp);
  }
  openTurn(w: Write, machine: MachineCheckpoint, turn: OpenTurn): ChildCheckpoint {
    return this.change(w, 'open', (cp) => {
      expect(cp.openTurn).toBeNull();
      cp.machine = structuredClone(machine);
      cp.openTurn = structuredClone(turn);
    });
  }
  dispatchActor(w: Write, i: number, callId: string): ChildCheckpoint {
    return this.change(w, 'dispatch', (cp) => {
      expect(cp.openTurn!.actors[i].progress.state).toBe('pending');
      expect(this.callIds).not.toContain(callId);
      this.callIds.push(callId);
      cp.openTurn!.actors[i].progress = { state: 'dispatched', callId };
    });
  }
  actorSucceeded(
    w: Write,
    i: number,
    callId: string,
    result: ActorResult,
    cost: CostRecord | null,
    costComplete: boolean,
  ): { checkpoint: ChildCheckpoint; transcript: TranscriptEntry | null } {
    let entry: TranscriptEntry | null = null;
    const checkpoint = this.change(w, 'success', (cp) => {
      expect(cp.openTurn!.actors[i].progress).toEqual({ state: 'dispatched', callId });
      cp.openTurn!.actors[i].progress = { state: 'succeeded', callId, result, costComplete };
      this.results.push({ callId, result: structuredClone(result), visible: cp.openTurn!.visible });
      if (cost) {
        expect(cost.id).toBe(callId);
        this.costs.push(cost);
        this.view.recordedSpendUsd += cost.costUsd;
      }
      if (cp.openTurn!.visible) {
        entry = {
          id: callId,
          run_id: w.childId,
          sequence_number: this.transcript.length + 1,
          actor: cp.openTurn!.actors[i].actorId,
          act_type: result.actType,
          content: result.content,
          is_ai_generated: result.isAiGenerated,
          phase_id: cp.openTurn!.phaseId,
          turn_act: cp.openTurn!.turn.act,
          timestamp: 'now',
        };
        this.transcript.push(entry);
      }
    });
    return { checkpoint, transcript: entry };
  }
  actorFailed(
    w: Write,
    i: number,
    callId: string,
    error: string,
    knownCost: CostRecord | null,
  ): ChildCheckpoint {
    return this.change(w, 'failed', (cp) => {
      expect(cp.openTurn!.actors[i].progress).toEqual({ state: 'dispatched', callId });
      cp.openTurn!.actors[i].progress = { state: 'uncertain', callId, error };
      if (knownCost) {
        expect(knownCost.id).toBe(callId);
        this.costs.push(knownCost);
        this.view.recordedSpendUsd += knownCost.costUsd;
      }
    });
  }
  checkpointTurn(w: Write, machine: MachineCheckpoint): ChildCheckpoint {
    return this.change(w, 'checkpoint', (cp) => {
      expect(
        cp.openTurn!.actors.every(
          (a) => a.progress.state === 'succeeded' && a.progress.costComplete,
        ),
      ).toBe(true);
      cp.machine = structuredClone(machine);
      cp.openTurn = null;
    });
  }
  finishChild(w: Write, machine: MachineCheckpoint, terminal: ChildTerminal): ChildCheckpoint {
    return this.change(w, 'finish', (cp) => {
      cp.machine = structuredClone(machine);
      cp.terminal = structuredClone(terminal);
    });
  }
  readTranscript(): TranscriptEntry[] {
    return structuredClone(this.transcript);
  }
  readCostEvents(): CostEvent[] {
    return this.costs.map((c) => ({
      timestamp: 'now',
      provider: c.provider,
      model: c.model,
      cost_usd: c.costUsd,
    }));
  }
}
function trusted(
  callOnce: (params: AgentCallParams) => Promise<AgentCallResult & { costComplete?: boolean }>,
): StrictTrustedService {
  return {
    validate: () => true,
    bind: (snapshot) => {
      expect(Object.isFrozen(snapshot)).toBe(true);
      expect(snapshot.provider.credentialScope).toBe('scope');
      // Deliberately allow malformed results to test the runtime trust boundary.
      return {
        callOnce: callOnce as (params: AgentCallParams) => Promise<StrictTransportResult>,
        drain: async () => {},
      };
    },
  };
}
const ok = async (): Promise<StrictTransportResult> => ({
  content: 'Dispositivo:\naccoglimento',
  isAiGenerated: true,
  costUsd: 0,
  costComplete: true,
});
const run = (
  store: FakeStore,
  service = trusted(ok),
  extra: Partial<StrictWorkerOptions> = {},
): Promise<StrictWorkerResult> =>
  runStrictWorker({
    store,
    lease,
    owner: workerIdentity,
    writes: workerWrites(store),
    trusted: service,
    ...extra,
  });

describe('isolated strict worker', () => {
  it('commits the prepared request identity before sending the same object', async () => {
    const store = new FakeStore();
    const body = '{"message":"exact"}';
    const request = Object.freeze({
      body,
      bodySha256: createHash('sha256').update(body).digest('hex'),
      requestBytes: Buffer.byteLength(body),
      costUpperBoundUsd: 0.5,
    });
    const writes = workerWrites(store);
    const dispatch = vi.fn(writes.dispatchActor);
    const send = vi.fn(async (actual: typeof request) => {
      expect(actual).toBe(request);
      expect(dispatch).toHaveBeenCalled();
      return ok();
    });
    const result = await run(
      store,
      {
        validate: () => true,
        bind: () => ({ prepare: () => request, callPrepared: send, drain: async () => {} }),
      },
      {
        writes: { ...writes, dispatchActor: dispatch },
        boundedDispatch: { tokensPerByte: 1, framingTokens: 0 },
        interruptAfterCheckpoint: () => true,
      },
    );
    expect(result.status).toBe('interrupted');
    expect(send).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]?.[4]).toEqual({
      version: 'strict-dispatch-bound-v1',
      bodySha256: request.bodySha256,
      requestBytes: request.requestBytes,
      costUpperBoundUsd: 0.5,
    });
  });

  it('stops cleanly with a reason when a request cannot be priced', async () => {
    const store = new FakeStore();
    const send = vi.fn(ok);
    const result = await run(
      store,
      {
        validate: () => true,
        bind: () => ({
          prepare: () => {
            throw new StrictRequestUnpriced('Strict bounded request input exceeds pricing limit');
          },
          callPrepared: send,
          drain: async () => {},
        }),
      },
      { boundedDispatch: { tokensPerByte: 1, framingTokens: 0 } },
    );
    expect(result).toMatchObject({
      status: 'stopped',
      reason: 'Strict bounded request input exceeds pricing limit',
    });
    expect(store.view.children[0].terminal?.status).toBe('stopped');
    expect(store.callIds).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  const dated = (date: string) => {
    const body = `{"date":"${date}"}`;
    return Object.freeze({
      body,
      bodySha256: createHash('sha256').update(body).digest('hex'),
      requestBytes: Buffer.byteLength(body),
      costUpperBoundUsd: 0.5,
      date,
    });
  };
  const dayChangedOnce = (store: FakeStore) => {
    const writes = workerWrites(store);
    let changed = false;
    return vi.fn((...args: Parameters<typeof writes.dispatchActor>) => {
      if (changed) return writes.dispatchActor(...args);
      changed = true;
      throw new PricingDayChanged();
    });
  };

  it('prepares again once when the pricing day changes before dispatch', async () => {
    const store = new FakeStore();
    const dispatch = dayChangedOnce(store);
    const prepare = vi
      .fn()
      .mockReturnValueOnce(dated('2026-11-15'))
      .mockReturnValue(dated('2026-11-16'));
    const send = vi.fn((_request: unknown) => ok());
    const result = await run(
      store,
      {
        validate: () => true,
        bind: () => ({ prepare, callPrepared: send, drain: async () => {} }),
      },
      {
        writes: { ...workerWrites(store), dispatchActor: dispatch },
        boundedDispatch: { tokensPerByte: 1, framingTokens: 0 },
      },
    );
    expect(result.status).toBe('completed');
    expect(prepare).toHaveBeenCalledTimes(send.mock.calls.length + 1);
    expect(send.mock.calls[0]?.[0]).toEqual(dated('2026-11-16'));
    expect(dispatch.mock.calls[1]?.[4]).toMatchObject({ pricingDate: '2026-11-16' });
    expect(store.callIds).toHaveLength(send.mock.calls.length);
    expect(store.callIds).toContain(dispatch.mock.calls[1]?.[3]);
    expect(store.callIds).not.toContain(dispatch.mock.calls[0]?.[3]);
  });

  it('stops cleanly when the pricing window ended with the day', async () => {
    const store = new FakeStore();
    const prepare = vi
      .fn()
      .mockReturnValueOnce(dated('2026-11-15'))
      .mockImplementation(() => {
        throw new StrictRequestUnpriced('Strict bounded request is outside the pricing window');
      });
    const send = vi.fn(ok);
    const result = await run(
      store,
      {
        validate: () => true,
        bind: () => ({ prepare, callPrepared: send, drain: async () => {} }),
      },
      {
        writes: { ...workerWrites(store), dispatchActor: dayChangedOnce(store) },
        boundedDispatch: { tokensPerByte: 1, framingTokens: 0 },
      },
    );
    expect(result).toMatchObject({
      status: 'stopped',
      reason: 'Strict bounded request is outside the pricing window',
    });
    expect(store.view.children[0].terminal?.status).toBe('stopped');
    expect(store.callIds).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not prepare a third time when the day changes twice', async () => {
    const store = new FakeStore();
    const prepare = vi.fn(() => dated('2026-11-15'));
    const send = vi.fn(ok);
    const result = await run(
      store,
      {
        validate: () => true,
        bind: () => ({ prepare, callPrepared: send, drain: async () => {} }),
      },
      {
        writes: {
          ...workerWrites(store),
          dispatchActor: () => {
            throw new PricingDayChanged();
          },
        },
        boundedDispatch: { tokensPerByte: 1, framingTokens: 0 },
      },
    );
    expect(result.status).toBe('error');
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(store.callIds).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['an invalid pricing policy', new Error('Strict bounded request pricing unavailable')],
    ['a defect', new TypeError('undefined is not a function')],
  ])('reports %s before dispatch as an error, not a stop', async (_label, failure) => {
    const store = new FakeStore();
    const send = vi.fn(ok);
    const result = await run(
      store,
      {
        validate: () => true,
        bind: () => ({
          prepare: () => {
            throw failure;
          },
          callPrepared: send,
          drain: async () => {},
        }),
      },
      { boundedDispatch: { tokensPerByte: 1, framingTokens: 0 } },
    );
    expect(result.status).toBe('error');
    expect(store.view.children[0].terminal).toBeNull();
    expect(store.callIds).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it('reports a prepared request with mismatched bytes as an integrity error', async () => {
    const store = new FakeStore();
    const send = vi.fn(ok);
    const result = await run(
      store,
      {
        validate: () => true,
        bind: () => ({
          prepare: () =>
            Object.freeze({
              body: 'changed',
              bodySha256: '0'.repeat(64),
              requestBytes: 7,
              costUpperBoundUsd: 0.5,
            }),
          callPrepared: send,
          drain: async () => {},
        }),
      },
      { boundedDispatch: { tokensPerByte: 1, framingTokens: 0 } },
    );
    expect(result).toEqual({ status: 'error', reason: 'Invalid prepared request' });
    expect(store.view.children[0].terminal).toBeNull();
    expect(store.callIds).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it('interrupts only after a clean checkpoint and does not repeat successful calls', async () => {
    const store = new FakeStore();
    const call = vi.fn(ok);
    const interrupted = await run(store, trusted(call), {
      interruptAfterCheckpoint: (checkpoint) => checkpoint.machine.turnsTaken === 1,
    });
    expect(interrupted).toEqual({
      status: 'interrupted',
      reason: 'Interrupted at clean boundary',
    });
    expect(store.operations).toEqual(['open', 'dispatch', 'success', 'checkpoint']);
    expect(store.view.children[0]).toMatchObject({ openTurn: null, terminal: null });
    expect(call).toHaveBeenCalledTimes(1);

    expect((await run(store, trusted(call))).status).toBe('completed');
    expect(call).toHaveBeenCalledTimes(3);
    expect(store.callIds).toHaveLength(3);
    expect(store.transcript).toHaveLength(2);
  });

  it('terminalizes an already-aborted worker before opening a turn', async () => {
    const store = new FakeStore();
    const controller = new AbortController();
    controller.abort();
    const call = vi.fn(ok);
    expect((await run(store, trusted(call), { signal: controller.signal })).status).toBe('stopped');
    expect(store.operations).toEqual(['finish']);
    expect(call).not.toHaveBeenCalled();
    expect(store.view.children[0]).toMatchObject({
      openTurn: null,
      terminal: { status: 'stopped' },
    });
  });

  it('keeps a partial-turn abort terminal instead of advertising a clean interruption', async () => {
    const store = new FakeStore();
    const controller = new AbortController();
    const call = vi.fn(ok);
    let committed = 0;
    expect(
      (
        await run(store, trusted(call), {
          signal: controller.signal,
          onActorCommitted: () => {
            if (++committed === 2) controller.abort();
          },
        })
      ).status,
    ).toBe('stopped');
    expect(store.view.children[0].openTurn?.actors.map((actor) => actor.progress.state)).toEqual([
      'succeeded',
      'pending',
    ]);
    expect(store.view.children[0].terminal?.status).toBe('stopped');
    expect(call).toHaveBeenCalledTimes(2);
    expect((await run(store, trusted(call))).status).toBe('stopped');
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('keeps a failed in-flight call uncertain even when stopped', async () => {
    const store = new FakeStore();
    const controller = new AbortController();
    const call = vi.fn(async () => {
      controller.abort();
      throw new Error('provider outcome unknown');
    });
    expect((await run(store, trusted(call), { signal: controller.signal })).status).toBe(
      'uncertain',
    );
    expect(store.view.children[0].openTurn?.actors[0].progress.state).toBe('uncertain');
    expect(store.view.children[0].terminal).toBeNull();
    expect(store.operations).toEqual(['open', 'dispatch', 'failed']);
    expect((await run(store, trusted(call))).status).toBe('uncertain');
    expect(call).toHaveBeenCalledOnce();
  });

  it('defers a graceful stop until the transport has drained', async () => {
    const store = new FakeStore();
    const controller = new AbortController();
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = run(
      store,
      {
        validate: () => true,
        bind: () => ({
          callOnce: ok,
          drain: async () => {
            entered();
            await held;
          },
        }),
      },
      { signal: controller.signal },
    );
    await started;
    controller.abort();
    expect(store.operations).toEqual(['open', 'dispatch']);
    release();
    expect((await pending).status).toBe('stopped');
    expect(store.operations).toEqual(['open', 'dispatch', 'success', 'checkpoint', 'finish']);
  });

  it('enforces the cap when abort and cap coincide at a checkpoint', async () => {
    const store = new FakeStore();
    store.view.snapshot.root.cost_cap_usd = 1;
    const controller = new AbortController();
    const call = vi.fn(async () => ({ ...(await ok()), costUsd: 1 }));
    expect(
      (
        await run(store, trusted(call), {
          signal: controller.signal,
          onActorCommitted: () => controller.abort(),
        })
      ).status,
    ).toBe('stopped_at_cap');
    expect(call).toHaveBeenCalledOnce();
    expect(store.view.children[0].terminal?.status).toBe('stopped_at_cap');
  });

  it('enforces the cap when checkpoint interruption is requested', async () => {
    const store = new FakeStore();
    store.view.snapshot.root.cost_cap_usd = 1;
    const call = vi.fn(async () => ({ ...(await ok()), costUsd: 1 }));
    expect(
      (
        await run(store, trusted(call), {
          interruptAfterCheckpoint: () => true,
        })
      ).status,
    ).toBe('stopped_at_cap');
    expect(call).toHaveBeenCalledOnce();
    expect(store.view.children[0].terminal?.status).toBe('stopped_at_cap');
  });

  it.each(['signal', 'checkpoint'] as const)(
    'completes the final turn before honoring %s interruption',
    async (interruption) => {
      const store = new FakeStore();
      const controller = new AbortController();
      const call = vi.fn(ok);
      let committed = 0;
      const result = await run(store, trusted(call), {
        signal: controller.signal,
        onActorCommitted: () => {
          if (++committed === 3 && interruption === 'signal') controller.abort();
        },
        interruptAfterCheckpoint: (checkpoint) =>
          interruption === 'checkpoint' && checkpoint.machine.turnsTaken === 2,
      });
      expect(result.status).toBe('completed');
      expect(call).toHaveBeenCalledTimes(3);
      expect(store.view.children[0]).toMatchObject({
        openTurn: null,
        terminal: { status: 'completed' },
      });
      expect(store.operations.at(-1)).toBe('finish');
    },
  );

  it('commits hidden and visible actors, including zero costs, and preserves same-turn prompt isolation', async () => {
    const store = new FakeStore();
    const prompts: string[] = [];
    const observed: string[] = [];
    const result = await run(
      store,
      trusted(async (p) => {
        prompts.push(p.prompt);
        return { ...(await ok()), content: `actor-${prompts.length}` };
      }),
      {
        onActorCommitted: () => {
          observed.push(store.operations.at(-1) ?? 'missing');
          throw new Error('observer');
        },
      },
    );
    expect(result.status).toBe('completed');
    expect(store.operations).toEqual([
      'open',
      'dispatch',
      'success',
      'checkpoint',
      'open',
      'dispatch',
      'success',
      'dispatch',
      'success',
      'checkpoint',
      'finish',
    ]);
    expect(store.costs).toHaveLength(3);
    expect(store.results.map((r) => [r.visible, r.result.content])).toEqual([
      [false, 'actor-1'],
      [true, 'actor-2'],
      [true, 'actor-3'],
    ]);
    expect(store.callIds).toHaveLength(3);
    expect(observed).toEqual(['success', 'success', 'success']);
    expect(store.costs.map((c) => c.costUsd)).toEqual([0, 0, 0]);
    expect(store.costs.map((c) => c.id)).toEqual(store.callIds);
    expect(store.transcript.map((e) => e.actor)).toEqual(['a', 'b']);
    expect(prompts[2]).not.toContain('actor-2');
    expect(store.view.children[0].terminal?.status).toBe('completed');
  });
  it('includes excerpts from both civil counsel in the final judge’s prompt', async () => {
    const store = new FakeStore();
    const snapshot = store.view.snapshot;
    snapshot.procedure = loadBundledProcedures().find(
      (procedure) => procedure.id === 'civil_ordinary',
    )!;
    store.view.children[0].machine.phaseSummary = createMachineState(
      snapshot.procedure,
      snapshot.children[0].profile,
      [],
    ).phaseSummary;
    let finalPrompt = '';
    const result = await run(
      store,
      trusted(async (params) => {
        const isBrief = params.prompt.includes(`l'atto "comparsa_conclusionale"`);
        if (params.prompt.includes(`l'atto "sentenza"`)) finalPrompt = params.prompt;
        return {
          ...(await ok()),
          content: isBrief ? `Final submission from ${params.role}` : (await ok()).content,
        };
      }),
    );
    expect(result.status).toBe('completed');
    expect(finalPrompt).toContain('comparse_conclusionali/comparsa_conclusionale');
    expect(finalPrompt).toContain('Final submission from attore');
    expect(finalPrompt).toContain('Final submission from convenuto');
  });

  it('never retries a dispatched failure or exposes provider error', async () => {
    const store = new FakeStore();
    const call = vi.fn(async () => {
      throw new Error('secret key');
    });
    expect((await run(store, trusted(call))).status).toBe('uncertain');
    expect(store.operations).toEqual(['open', 'dispatch', 'failed']);
    expect(JSON.stringify(store.view)).not.toContain('secret key');
    expect((await run(store, trusted(call))).status).not.toBe('completed');
    expect(call).toHaveBeenCalledTimes(1);
  });
  it('records a known failure cost against the dispatched call without retrying', async () => {
    const store = new FakeStore();
    const call = vi.fn(async () => {
      throw Object.assign(new Error('secret key'), {
        costUsd: 0.25,
        tokens: { input: 12, output: 4 },
      });
    });
    expect((await run(store, trusted(call))).status).toBe('uncertain');
    expect(store.operations).toEqual(['open', 'dispatch', 'failed']);
    expect(store.costs).toEqual([
      {
        id: store.callIds[0],
        runId: 'child',
        provider: 'openai',
        model: 'model',
        costUsd: 0.25,
        inputTokens: 12,
        outputTokens: 4,
      },
    ]);
    expect(store.view.recordedSpendUsd).toBe(0.25);
    expect(JSON.stringify(store.view)).not.toContain('secret key');
    expect((await run(store, trusted(call))).status).toBe('uncertain');
    expect(call).toHaveBeenCalledTimes(1);
    expect(store.costs).toHaveLength(1);
  });
  it('records known cost if resolution rejects a returned result', async () => {
    const store = new FakeStore();
    const result = await run(
      store,
      trusted(async () => ({ content: 'x', isAiGenerated: undefined!, costUsd: 0 })),
    );
    expect(result.status).toBe('uncertain');
    expect(store.operations).toEqual(['open', 'dispatch', 'failed']);
    expect(store.costs).toMatchObject([{ id: store.callIds[0], costUsd: 0 }]);
  });
  it.each([undefined, -1, Infinity, NaN])(
    'does not claim an invalid failure cost (%s) is known',
    async (costUsd) => {
      const store = new FakeStore();
      const result = await run(
        store,
        trusted(async () => {
          throw Object.assign(new Error('failed'), { costUsd });
        }),
      );
      expect(result.status).toBe('uncertain');
      expect(store.costs).toEqual([]);
      expect(store.operations).toEqual(['open', 'dispatch', 'failed']);
    },
  );
  it('stores unknown cost and blocks future calls', async () => {
    const store = new FakeStore();
    const call = vi.fn(async () => ({ content: 'x', isAiGenerated: true }));
    expect((await run(store, trusted(call))).status).toBe('uncertain');
    expect(store.costs).toHaveLength(0);
    expect(store.view.children[0].openTurn?.actors[0].progress).toMatchObject({
      state: 'succeeded',
      costComplete: false,
    });
    await run(store, trusted(call));
    expect(call).toHaveBeenCalledTimes(1);
  });
  it.each([
    { costUsd: 0, costComplete: false },
    { costUsd: 0.25, costComplete: false },
    { costUsd: 0 },
    { costUsd: 0.25 },
    { costUsd: undefined, costComplete: true },
    { costUsd: -1, costComplete: true },
  ])('blocks concurrent turn peers and resume on incomplete cost: %o', async (metadata) => {
    const store = new FakeStore();
    const child = { ...store.view.snapshot.children[0], id: 'child-2' };
    store.view.snapshot.children.push(child);
    store.view.children.push({ ...structuredClone(store.view.children[0]), childId: child.id });
    let calls = 0;
    const call = vi.fn(async () =>
      ++calls === 1 ? ok() : { content: 'result', isAiGenerated: true, ...metadata },
    );
    const committed = vi.fn();
    expect((await run(store, trusted(call), { onActorCommitted: committed })).status).toBe(
      'uncertain',
    );
    expect(call).toHaveBeenCalledTimes(2);
    expect(committed).toHaveBeenCalledTimes(2);
    expect(store.results).toHaveLength(2);
    expect(store.operations.filter((op) => op === 'success')).toHaveLength(2);
    expect(store.view.children[0].openTurn?.actors.map((actor) => actor.progress.state)).toEqual([
      'succeeded',
      'pending',
    ]);
    expect(store.view.children[0].openTurn?.actors[0].progress).toMatchObject({
      state: 'succeeded',
      callId: store.callIds[1],
      costComplete: false,
    });
    const known = typeof metadata.costUsd === 'number' && metadata.costUsd >= 0;
    expect(store.costs).toHaveLength(known ? 2 : 1);
    if (known)
      expect(store.costs[1]).toMatchObject({ id: store.callIds[1], costUsd: metadata.costUsd });
    expect(store.view.children[1].revision).toBe(0);
    expect((await run(store, trusted(call), { onActorCommitted: committed })).status).toBe(
      'uncertain',
    );
    expect(call).toHaveBeenCalledTimes(2);
    expect(committed).toHaveBeenCalledTimes(2);
    expect(store.results).toHaveLength(2);
  });
  it('does not send a call after a dispatch commit with lost acknowledgement', async () => {
    const store = new FakeStore();
    store.throwAfter = 'dispatch';
    const call = vi.fn(ok);
    expect((await run(store, trusted(call))).status).toBe('uncertain');
    store.throwAfter = null;
    await run(store, trusted(call));
    expect(call).not.toHaveBeenCalled();
  });
  it('retains children when a cap refusal has no durable evidence', async () => {
    const store = new FakeStore();
    const child = { ...store.view.snapshot.children[0], id: 'child-2' };
    store.view.snapshot.children.push(child);
    store.view.children.push({ ...structuredClone(store.view.children[0]), childId: child.id });
    const writes = workerWrites(store);
    const dispatch = writes.dispatchActor;
    let attempts = 0;
    writes.dispatchActor = (...args) =>
      ++attempts === 3 ? { kind: 'cap_refused' } : dispatch(...args);
    const call = vi.fn(ok);
    const result = await run(store, trusted(call), { writes });
    expect(result).toEqual({
      status: 'error',
      reason: 'Dispatch refused without durable cap evidence',
    });
    expect(call).toHaveBeenCalledTimes(2);
    expect(store.operations).toEqual([
      'open',
      'dispatch',
      'success',
      'checkpoint',
      'open',
      'dispatch',
      'success',
    ]);
    expect(store.view.children[0].openTurn?.actors.map((actor) => actor.progress.state)).toEqual([
      'succeeded',
      'pending',
    ]);
    expect(store.view.children[1].revision).toBe(0);
    expect(store.view.children.every((checkpoint) => checkpoint.terminal === null)).toBe(true);
  });
  it.each(['child', 'revision', 'machine', 'actor', 'terminal'])(
    'rejects a malformed durable cap refusal checkpoint (%s)',
    async (field) => {
      const store = new FakeStore();
      const writes = workerWrites(store);
      writes.dispatchActor = () => {
        const checkpoint = structuredClone(store.view.children[0]);
        checkpoint.revision++;
        if (field === 'child') checkpoint.childId = 'other';
        if (field === 'revision') checkpoint.revision++;
        if (field === 'machine') checkpoint.machine.turnsTaken++;
        if (field === 'actor') checkpoint.openTurn!.actors[0].actorId = 'other';
        if (field === 'terminal')
          checkpoint.terminal = {
            status: 'completed',
            sentenza: strictSentenza(
              createMachineState(
                store.view.snapshot.procedure,
                store.view.snapshot.children[0].profile,
                store.view.snapshot.children[0].axes,
              ),
              checkpoint.childId,
            ),
          };
        return { kind: 'cap_refused', checkpoint };
      };
      const call = vi.fn(ok);
      const result = await run(store, trusted(call), { writes });
      expect(result.status).toBe('uncertain');
      expect(call).not.toHaveBeenCalled();
      expect(store.operations).toEqual(['open']);
    },
  );
  it.each([null, {}, { kind: 'unknown' }, { kind: 'created' }, { kind: 'cap_refused', extra: 1 }])(
    'treats malformed dispatch outcome %s as uncertain without sending',
    async (outcome) => {
      const store = new FakeStore();
      const writes = workerWrites(store);
      writes.dispatchActor = () => outcome as ReturnType<typeof writes.dispatchActor>;
      const call = vi.fn(ok);
      expect((await run(store, trusted(call), { writes })).status).toBe('uncertain');
      expect(call).not.toHaveBeenCalled();
      expect(store.operations).toEqual(['open']);
    },
  );
  it('treats a failed mutation after refusal as uncertain', async () => {
    const store = new FakeStore();
    const writes = workerWrites(store);
    writes.dispatchActor = () => {
      throw new Error('commit failed');
    };
    const call = vi.fn(ok);
    expect((await run(store, trusted(call), { writes })).status).toBe('uncertain');
    expect(call).not.toHaveBeenCalled();
    expect(store.operations).toEqual(['open']);
  });
  it('does not retry a success with lost acknowledgement', async () => {
    const store = new FakeStore();
    store.throwAfter = 'success';
    const call = vi.fn(ok);
    expect((await run(store, trusted(call))).status).toBe('uncertain');
    store.throwAfter = null;
    expect((await run(store, trusted(call))).status).toBe('completed');
    expect(call).toHaveBeenCalledTimes(3);
  });
  it('resumes after an acknowledged complete actor without exposing its output to its peer', async () => {
    const store = new FakeStore();
    const prompts: string[] = [];
    let callbacks = 0;
    const service = trusted(async (params) => {
      prompts.push(params.prompt);
      return { ...(await ok()), content: `result-${prompts.length}` };
    });
    const first = await run(store, service, {
      onActorCommitted: () => {
        if (++callbacks === 1) store.throwAfter = 'success';
      },
    });
    expect(first.status).toBe('uncertain');
    expect(prompts).toHaveLength(2);
    store.throwAfter = null;
    expect((await run(store, service)).status).toBe('completed');
    expect(prompts).toHaveLength(3);
    expect(prompts[2]).not.toContain('result-2');
    expect(store.transcript.map((entry) => entry.content)).toEqual(['result-2', 'result-3']);
  });
  it.each(['open', 'checkpoint', 'finish'])(
    'does not retry an unknown %s mutation outcome within the invocation',
    async (operation) => {
      const store = new FakeStore();
      store.throwAfter = operation;
      const call = vi.fn(ok);
      const result = await run(store, trusted(call));
      expect(result.status).toBe('uncertain');
      expect(store.operations.filter((op) => op === operation)).toHaveLength(1);
    },
  );
  it('stops all siblings after a failed call, and blocks resume before any sibling dispatch', async () => {
    const store = new FakeStore();
    const child = { ...store.view.snapshot.children[0], id: 'child-2' };
    store.view.snapshot.children.push(child);
    store.view.children.push({ ...structuredClone(store.view.children[0]), childId: child.id });
    const call = vi.fn(async () => {
      throw new Error('failure');
    });
    expect((await run(store, trusted(call))).status).toBe('uncertain');
    expect(store.view.children[1].revision).toBe(0);
    expect((await run(store, trusted(call))).status).toBe('uncertain');
    expect(call).toHaveBeenCalledTimes(1);
  });
  it.each(['dispatched', 'uncertain', 'incomplete cost'] as const)(
    'does not terminalize siblings after cancellation when a fresh view has %s',
    async (ambiguous) => {
      const store = new FakeStore();
      const child = { ...store.view.snapshot.children[0], id: 'child-2' };
      store.view.snapshot.children.push(child);
      store.view.children.push({ ...structuredClone(store.view.children[0]), childId: child.id });
      const controller = new AbortController();
      const call = vi.fn(ok);
      const result = await run(store, trusted(call), {
        signal: controller.signal,
        onActorCommitted: () => {
          const turn = structuredClone(store.view.children[0].openTurn!);
          turn.actors[0].progress =
            ambiguous === 'dispatched'
              ? { state: 'dispatched', callId: 'other-call' }
              : ambiguous === 'uncertain'
                ? { state: 'uncertain', callId: 'other-call', error: 'unknown' }
                : {
                    state: 'succeeded',
                    callId: 'other-call',
                    result: { content: 'answer', actType: 'written', isAiGenerated: true },
                    costComplete: false,
                  };
          store.view.children[1].openTurn = turn;
          controller.abort();
        },
      });
      expect(result.status).toBe('uncertain');
      expect(call).toHaveBeenCalledTimes(1);
      expect(store.view.children.map((checkpoint) => checkpoint.terminal)).toEqual([null, null]);
      expect(store.operations).toEqual(['open', 'dispatch', 'success', 'checkpoint']);
    },
  );
  it('does not terminalize after cancellation if the fresh store view is unavailable', async () => {
    const store = new FakeStore();
    const controller = new AbortController();
    const call = vi.fn(ok);
    const result = await run(store, trusted(call), {
      signal: controller.signal,
      onActorCommitted: () => {
        controller.abort();
        vi.spyOn(store, 'load').mockImplementation(() => {
          throw new Error('unavailable');
        });
      },
    });
    expect(result.status).toBe('uncertain');
    expect(call).toHaveBeenCalledTimes(1);
    expect(store.view.children[0].terminal).toBeNull();
    expect(store.operations).toEqual(['open', 'dispatch', 'success', 'checkpoint']);
  });
  it('stops in a partial turn at cap without checkpointing it as complete', async () => {
    const store = new FakeStore();
    store.view.snapshot.root.cost_cap_usd = 1;
    let n = 0;
    const result = await run(
      store,
      trusted(async () => ({ ...(await ok()), costUsd: ++n === 2 ? 1 : 0 })),
    );
    expect(result.status).toBe('stopped_at_cap');
    expect(n).toBe(2);
    expect(store.view.children[0].openTurn?.actors.map((a) => a.progress.state)).toEqual([
      'succeeded',
      'pending',
    ]);
    expect(store.operations.filter((o) => o === 'checkpoint')).toHaveLength(1);
    expect(store.view.children[0].terminal?.sentenza.normalized_outcome).toBe('partial');
  });
  it('fails closed if the store cannot terminalize a partial turn', async () => {
    const store = new FakeStore();
    store.view.snapshot.root.cost_cap_usd = 1;
    vi.spyOn(store, 'finishChild').mockImplementation(() => {
      throw new Error('unsupported');
    });
    let n = 0;
    const result = await run(
      store,
      trusted(async () => ({ ...(await ok()), costUsd: ++n === 2 ? 1 : 0 })),
    );
    expect(result.status).toBe('uncertain');
    expect(store.view.children[0].terminal).toBeNull();
    expect(store.view.children[0].openTurn?.actors.map((a) => a.progress.state)).toEqual([
      'succeeded',
      'pending',
    ]);
  });
  it('refuses failed validation before binding or calling', async () => {
    const store = new FakeStore();
    const bind = vi.fn(() => ({ callOnce: ok, drain: async () => {} }));
    const result = await run(store, {
      validate: () => {
        throw new Error('invalid');
      },
      bind,
    });
    expect(result.status).toBe('error');
    expect(bind).not.toHaveBeenCalled();
    expect(store.operations).toEqual([]);
  });
  it('joins a slow call before stopping and persists its result', async () => {
    const store = new FakeStore();
    const controller = new AbortController();
    let release!: (r: StrictTransportResult) => void;
    const entered = vi.fn();
    const pending = run(
      store,
      trusted(() => {
        entered();
        return new Promise((resolve) => {
          release = resolve;
        });
      }),
      { signal: controller.signal },
    );
    await vi.waitFor(() => expect(entered).toHaveBeenCalled());
    controller.abort();
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    release(await ok());
    expect((await pending).status).toBe('stopped');
    expect(store.operations).toContain('success');
  });
  it('reuses terminal children and refuses invalid trusted binding', async () => {
    const store = new FakeStore();
    await run(store);
    const ops = [...store.operations];
    const bind = vi.fn(() => {
      throw new Error('bad credential');
    });
    expect((await run(store, { validate: () => true, bind })).status).toBe('completed');
    expect(bind).not.toHaveBeenCalled();
    expect(store.operations).toEqual(ops);
    const fresh = new FakeStore();
    expect((await run(fresh, { validate: () => true, bind })).status).toBe('error');
    expect(fresh.operations).toEqual([]);
  });
});

describe('strict sentenza extraction', () => {
  it.each([
    ['Dispositivo: rigetto\nSpese compensate', 'rigetto\nSpese compensate', 'unfavourable'],
    ['Dispositivo: accoglimento\nSpese compensate', 'accoglimento\nSpese compensate', 'favourable'],
    ['Dispositivo:\nrigetto\nSpese compensate', 'rigetto\nSpese compensate', 'unfavourable'],
    ['Dispositivo: rigetto', 'rigetto', 'unfavourable'],
    ['Per questi motivi: rigetto\nSpese compensate', 'rigetto\nSpese compensate', 'unfavourable'],
    ['Dispositivo: respinge la domanda', 'respinge la domanda', 'unfavourable'],
    ['Dispositivo: non è accertato alcun danno', 'non è accertato alcun danno', 'unfavourable'],
  ])('preserves ruling text for %s', (content, dispositivo, outcome) => {
    const { snapshot } = fixture();
    const child = snapshot.children[0];
    const state = createMachineState(snapshot.procedure, child.profile, child.axes);
    state.status = 'completed';
    state.turnResults.ruling = { decision: content };
    expect(strictSentenza(state, child.id)).toMatchObject({
      dispositivo,
      normalized_outcome: outcome,
    });
    state.status = 'stopped';
    expect(strictSentenza(state, child.id).normalized_outcome).toBe('partial');
  });
  it('preserves inline and multiline text in each section', () => {
    const { snapshot } = fixture();
    const child = snapshot.children[0];
    const state = createMachineState(snapshot.procedure, child.profile, child.axes);
    state.turnResults.ruling = {
      decision:
        'Fatti: primo\nsecondo\nDiritto: norma\nMotivazione:\nragione\nDispositivo: rigetto\nSpese compensate',
    };
    expect(strictSentenza(state, child.id)).toMatchObject({
      fatti: 'primo\nsecondo',
      diritto: 'norma',
      motivazione: 'ragione',
      dispositivo: 'rigetto\nSpese compensate',
    });
  });
});
