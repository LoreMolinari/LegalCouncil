import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { assertStrictV2DispatchBudget } from '../../src/db/strict-v2-dispatch-budget.js';
import { advanceTurn, createMachineState } from '../../src/engine/state-machine.js';
import { replayStrictV2Event } from '../../src/engine/strict-validator-v2-replay.js';
import { prepareStrictWorkerRequest } from '../../src/engine/strict-worker-prepared.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import {
  validStrictV2DirectDispatchBound,
  validStrictV2DispatchBound,
  validStrictV2ProxyDispatchEstimate,
} from '../../src/types/strict-v2-dispatch.js';
import type { StrictV2ReplayState } from '../../src/types/strict-v2-history.js';
import { validDirectSettlementCosts } from '../../src/types/strict-v2-settlement-cost.js';
import type { StrictPreparedTransport } from '../../src/engine/strict-worker-contract.js';

const body = '{"test":true}';
const bodySha256 = createHash('sha256').update(body).digest('hex');
const proxy = {
  version: 'strict-dispatch-proxy-estimate-v1' as const,
  bodySha256,
  requestBytes: Buffer.byteLength(body),
  proxyCostEstimateUsd: 1,
};
const direct = {
  version: 'strict-dispatch-bound-v1' as const,
  bodySha256,
  requestBytes: Buffer.byteLength(body),
  costUpperBoundUsd: 1,
};

describe('strict v2 proxy request accounting', () => {
  it('validates distinct exact artifacts and finite nonnegative amounts', () => {
    expect(validStrictV2DirectDispatchBound(direct)).toBe(true);
    expect(validStrictV2DispatchBound(direct)).toBe(true);
    expect(validStrictV2ProxyDispatchEstimate(proxy)).toBe(true);
    expect(validStrictV2DispatchBound(proxy)).toBe(true);
    expect(validStrictV2DirectDispatchBound(proxy)).toBe(false);
    for (const amount of [-1, Infinity, NaN, null, '1']) {
      expect(validStrictV2DispatchBound({ ...proxy, proxyCostEstimateUsd: amount })).toBe(false);
    }
    expect(validStrictV2DispatchBound({ ...proxy, costUpperBoundUsd: 1 })).toBe(false);
    expect(validStrictV2DispatchBound({ ...proxy, bodySha256: 'bad' })).toBe(false);
  });

  it('captures a frozen proxy request without turning its estimate into a bound', () => {
    const request = Object.freeze({
      body,
      bodySha256,
      requestBytes: Buffer.byteLength(body),
      costUpperBoundUsd: null,
      proxyCostEstimateUsd: 1,
    });
    const transport: StrictPreparedTransport = {
      prepare: () => request,
      callPrepared: () => Promise.reject(new Error('not called')),
      drain: () => Promise.resolve(),
    };
    const prepared = prepareStrictWorkerRequest(
      transport,
      { tokensPerByte: 1, framingTokens: 0 },
      { role: 'judge', prompt: 'prompt', tier: 1 },
    );
    expect(prepared.bound).toEqual(proxy);
    expect(prepared.prepared).toBe(request);
    expect(() =>
      prepareStrictWorkerRequest(
        { ...transport, prepare: () => Object.freeze({ ...request, body: 'changed' }) },
        { tokensPerByte: 1, framingTokens: 0 },
        { role: 'judge', prompt: 'prompt', tier: 1 },
      ),
    ).toThrow(/prepared request/);
  });

  it('enforces the estimate against the ledger and the additional guard', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      expect(
        strictV2Write(db, () => assertStrictV2DispatchBudget(db, 'root', () => 1, proxy)),
      ).toBe('allowed');
      expect(
        strictV2Write(db, () =>
          assertStrictV2DispatchBudget(db, 'root', undefined, {
            ...proxy,
            proxyCostEstimateUsd: 2.01,
          }),
        ),
      ).toBe('cap_refused');
      expect(
        strictV2Write(db, () => assertStrictV2DispatchBudget(db, 'root', () => 0.5, proxy)),
      ).toBe('cap_refused');
      expect(() =>
        strictV2Write(db, () =>
          assertStrictV2DispatchBudget(db, 'root', () => null, {
            ...proxy,
            proxyCostEstimateUsd: 3,
          }),
        ),
      ).toThrow(/invalid cost guard/);
    } finally {
      db.close();
    }
  });

  it('replays only the artifact appropriate to the provider, preserving unbounded history', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      const snapshot = input.snapshot;
      const checkpoint = structuredClone(input.checkpoints[0]);
      const machine = createMachineState(snapshot.run.procedure, snapshot.run.root.profile, []);
      machine.status = 'running';
      checkpoint.openTurn = openStrictTurn(advanceTurn(machine)!, () => 1);
      const next = structuredClone(checkpoint);
      next.openTurn!.actors[0].progress = { state: 'dispatched', callId: 'call' };
      next.revision++;
      const event = {
        type: 'dispatch' as const,
        childId: 'child',
        preRevision: checkpoint.revision,
        actorIndex: 0,
        callId: 'call',
        checkpointSha256: strictV2Encode(next).sha256,
      };
      const state = (): StrictV2ReplayState => ({
        snapshot,
        children: new Map([['child', structuredClone(checkpoint)]]),
        attempts: [
          { rootId: 'root', generation: 1, ownerPid: 1, processIdentity: 'p', state: 'active' },
        ],
        calls: [],
        costs: [],
        transcripts: [],
        outcomes: [],
        capRefused: false,
        status: 'running',
      });
      expect(() => replayStrictV2Event(state(), { ...event, bound: direct }, 1)).not.toThrow();
      expect(() => replayStrictV2Event(state(), { ...event, bound: proxy }, 1)).toThrow();
      expect(() => replayStrictV2Event(state(), event, 1)).not.toThrow();
      snapshot.run.provider.provider = 'litellm';
      expect(() => replayStrictV2Event(state(), { ...event, bound: proxy }, 1)).not.toThrow();
      expect(() => replayStrictV2Event(state(), { ...event, bound: direct }, 1)).toThrow();
      expect(() => replayStrictV2Event(state(), event, 1)).not.toThrow();
      expect(() =>
        replayStrictV2Event(state(), { ...event, bound: { ...proxy, proxyCostEstimateUsd: 3 } }, 1),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it('never accepts a proxy estimate as direct settlement proof', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      const history = {
        snapshot: strictV2Encode({
          ...input.snapshot,
          pricing: {
            ...input.snapshot.pricing,
            policy: {
              maxInputTokens: 10,
              maxOutputTokens: 10,
            },
          },
        }),
        journal: [strictV2Encode({ event: { type: 'dispatch', callId: 'call', bound: proxy } })],
        costs: [{ id: 'call', costUsd: 0.5, inputTokens: 1, outputTokens: 1 }],
      } as Parameters<typeof validDirectSettlementCosts>[0];
      expect(validDirectSettlementCosts(history)).toBe(false);
      history.journal = [
        strictV2Encode({ event: { type: 'dispatch', callId: 'call', bound: direct } }),
      ];
      expect(validDirectSettlementCosts(history)).toBe(true);
      history.costs[0].costUsd = 1.01;
      expect(validDirectSettlementCosts(history)).toBe(false);
    } finally {
      db.close();
    }
  });
});
