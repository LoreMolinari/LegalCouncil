import { describe, expect, it, vi } from 'vitest';
import { createGenerationPricingEvidence } from '../../src/engine/generation-pricing-evidence.js';
import { validGenerationPricingCall } from '../../src/engine/generation-pricing-cost.js';
import { estimateHistoricalStrictV2Pricing } from '../../src/engine/strict-v2-pricing.js';
import { capabilityTable } from '../../src/engine/providers/models.js';
import * as pricingHistory from '../../src/engine/strict-v2-pricing-history-catalog.js';
import {
  replayStrictV2Generations,
  type StrictV2GenerationPricingReplayContext,
} from '../../src/engine/strict-validator-v2-generations.js';
import { initialStrictV2Replay } from '../../src/engine/strict-validator-v2.js';
import { replayStrictV2Event } from '../../src/engine/strict-validator-v2-replay.js';
import { advanceTurn } from '../../src/engine/state-machine.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { save, toMachine } from '../../src/engine/strict-worker-state.js';
import { strictV2Decode, strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type {
  StrictV2Event,
  StrictV2History,
  StrictV2Snapshot,
} from '../../src/types/strict-v2-history.js';
import { adaptVerifiedStrictV2History } from '../../src/db/strict-v2-adapter-validated.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from '../db/strict-v2-accepted-fixture.js';

const date = '2026-11-15';

function fixture(refusal = false, version: 1 | 2 = 1, proxy = false) {
  const { db, input } = strictV2InitialFixture();
  db.close();
  const snapshot = structuredClone(input.snapshot) as StrictV2Snapshot;
  snapshot.run.provider.model = 'gpt-6-astra';
  snapshot.run.provider.maxTokens = 10_000;
  if (proxy) snapshot.run.provider.provider = 'litellm';
  const identity = { rootId: 'root', generation: 1 };
  const result = createGenerationPricingEvidence(identity, {
    provider: proxy ? 'litellm' : 'openai',
    model: 'gpt-6-astra',
    validFrom: date,
    validThrough: date,
    maxInputTokens: 300_000,
    maxOutputTokens: 10_000,
    cacheMode: 'included-in-input-no-storage',
  });
  if (!result.ok) throw new Error('Missing pricing');
  snapshot.pricing = {
    ...snapshot.pricing,
    policy: JSON.parse(strictV2Encode(result.value.policy).json),
  };
  snapshot.run.pricing = snapshot.pricing;
  let amount: number;
  if (result.value.kind === 'catalog-bound') {
    const maximum = estimateHistoricalStrictV2Pricing(result.value.policy, {
      inputTokens: 300_000,
      outputTokens: 10_000,
      date,
    });
    if (!maximum.ok) throw new Error('Missing estimate');
    amount = maximum.value.costUsd;
  } else {
    amount =
      (300_000 * result.value.rates.inputUsdPerMillion) / 1_000_000 +
      (10_000 * result.value.rates.outputUsdPerMillion) / 1_000_000;
  }
  snapshot.run.root.cost_cap_usd = refusal ? amount / 2 : amount + 1;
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
    attempts: [],
    calls: [],
    costs: [],
    transcripts: [],
    outcomes: [],
  };
  function append(event: StrictV2Event): void {
    const operationId = `op-${history.journal.length + 1}`;
    const bytes = strictV2Encode({
      version: 2,
      rootId: 'root',
      generation: 1,
      revision: history.journal.length + 1,
      operationId,
      previousSha256: history.journal.at(-1)?.sha256 ?? null,
      event,
    });
    history.journal.push(bytes);
    history.operationReceipts.push({ operationId, journalSha256: bytes.sha256 });
  }
  append({
    type: 'launch',
    snapshotSha256: snapshotBytes.sha256,
    ownerPid: 99,
    processIdentity: 'owner',
  });
  const state = initialStrictV2Replay(snapshot);
  replayStrictV2Event(
    state,
    {
      type: 'launch',
      snapshotSha256: snapshotBytes.sha256,
      ownerPid: 99,
      processIdentity: 'owner',
    },
    1,
  );
  const checkpoint = state.children.get('child')!;
  const projected = structuredClone(checkpoint);
  const machine = toMachine(snapshot.run, projected);
  projected.openTurn = openStrictTurn(advanceTurn(machine)!, () => 1);
  projected.machine = save(machine, 1);
  projected.revision++;
  append({
    type: 'open',
    childId: 'child',
    preRevision: 1,
    checkpointSha256: strictV2Encode(projected).sha256,
  });
  const commonBound = {
    bodySha256: 'a'.repeat(64),
    requestBytes: 100,
  };
  const bound = proxy
    ? version === 2
      ? {
          ...commonBound,
          version: 'strict-dispatch-proxy-estimate-v2' as const,
          pricingDate: date,
          proxyCostEstimateUsd: amount,
        }
      : {
          ...commonBound,
          version: 'strict-dispatch-proxy-estimate-v1' as const,
          proxyCostEstimateUsd: amount,
        }
    : version === 2
      ? {
          ...commonBound,
          version: 'strict-dispatch-bound-v2' as const,
          pricingDate: date,
          costUpperBoundUsd: amount,
        }
      : { ...commonBound, version: 'strict-dispatch-bound-v1' as const, costUpperBoundUsd: amount };
  if (!refusal) projected.openTurn.actors[0].progress = { state: 'dispatched', callId: 'call' };
  projected.revision++;
  const common = {
    childId: 'child',
    preRevision: 2,
    actorIndex: 0,
    bound,
    checkpointSha256: strictV2Encode(projected).sha256,
  };
  append(
    refusal ? { type: 'cap_refusal', ...common } : { type: 'dispatch', callId: 'call', ...common },
  );
  const evidence = strictV2Encode(result.value);
  const pricing: StrictV2GenerationPricingReplayContext = {
    records: [{ ...identity, evidence }],
    markers: [{ ...identity, evidenceSha256: evidence.sha256 }],
    dates: [{ operationId: 'op-3', journalSha256: history.journal[2].sha256, date }],
    verifyDate: () => true,
  };
  return { history, pricing };
}

describe('generation pricing replay integration', () => {
  it.each([false, true])('validates in-flight dispatch and cap refusal (%s)', (refusal) => {
    const { history, pricing } = fixture(refusal);
    const state = replayStrictV2Generations(history, pricing);
    expect(state.capRefused).toBe(refusal);
    expect(state.calls.length).toBe(refusal ? 0 : 1);
    expect(() => replayStrictV2Generations(history)).not.toThrow();
  });

  it('requires independently verified date provenance and exact evidence markers', () => {
    const { history, pricing } = fixture();
    expect(() => replayStrictV2Generations(history, { ...pricing, markers: [] })).toThrow();
    expect(() => replayStrictV2Generations(history, { ...pricing, records: [] })).toThrow();
    expect(() => replayStrictV2Generations(history, { ...pricing, dates: [] })).toThrow();
    expect(() =>
      replayStrictV2Generations(history, { ...pricing, verifyDate: () => false }),
    ).toThrow();
    expect(() =>
      replayStrictV2Generations(history, {
        ...pricing,
        dates: [{ ...pricing.dates[0], journalSha256: '0'.repeat(64) }],
      }),
    ).toThrow();
    expect(() =>
      replayStrictV2Generations(history, {
        ...pricing,
        dates: [{ ...pricing.dates[0], date: '2026-11-16' }],
      }),
    ).toThrow();
  });

  it.each([false, true])('binds generation request limits to the snapshot, proxy=%s', (proxy) => {
    const { history, pricing } = fixture(false, 2, proxy);
    expect(() => replayStrictV2Generations(history, { ...pricing, dates: [] })).not.toThrow();
    for (const limits of [
      { maxInputTokens: 1, maxOutputTokens: 10_000 },
      { maxInputTokens: 300_000, maxOutputTokens: 1 },
    ]) {
      const result = createGenerationPricingEvidence(
        { rootId: 'root', generation: 1 },
        {
          provider: proxy ? 'litellm' : 'openai',
          model: 'gpt-6-astra',
          validFrom: date,
          validThrough: date,
          ...limits,
          cacheMode: 'included-in-input-no-storage',
        },
      );
      if (!result.ok) throw new Error('Missing pricing');
      const evidence = strictV2Encode(result.value);
      expect(() =>
        replayStrictV2Generations(history, {
          ...pricing,
          records: [{ rootId: 'root', generation: 1, evidence }],
          markers: [{ rootId: 'root', generation: 1, evidenceSha256: evidence.sha256 }],
          dates: [],
        }),
      ).toThrow();
    }
  });

  it.each([false, true])('requires external dates for v1 proxy=%s', (proxy) => {
    const { history, pricing } = fixture(false, 1, proxy);
    expect(() => replayStrictV2Generations(history, pricing)).not.toThrow();
    expect(() => replayStrictV2Generations(history, { ...pricing, dates: [] })).toThrow();
    expect(() =>
      replayStrictV2Generations(history, { ...pricing, verifyDate: () => false }),
    ).toThrow();
  });

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])('uses the v2 journal date for refusal=%s proxy=%s', (refusal, proxy) => {
    const { history, pricing } = fixture(refusal, 2, proxy);
    expect(replayStrictV2Generations(history, { ...pricing, dates: [] }).capRefused).toBe(refusal);
    expect(() => replayStrictV2Generations(history, pricing)).not.toThrow();
    expect(() => replayStrictV2Generations(history)).not.toThrow();
    expect(() =>
      replayStrictV2Generations(history, { ...pricing, verifyDate: () => false }),
    ).toThrow();
    expect(() =>
      replayStrictV2Generations(history, {
        ...pricing,
        dates: [{ ...pricing.dates[0], date: '2026-11-16' }],
      }),
    ).toThrow();
    expect(() =>
      replayStrictV2Generations(history, {
        ...pricing,
        dates: [{ ...pricing.dates[0], journalSha256: '0'.repeat(64) }],
      }),
    ).toThrow();
    expect(() =>
      replayStrictV2Generations(history, {
        ...pricing,
        dates: [pricing.dates[0], pricing.dates[0]],
      }),
    ).toThrow();
    expect(() =>
      replayStrictV2Generations(history, {
        ...pricing,
        dates: [{ ...pricing.dates[0], operationId: 'op-2' }],
      }),
    ).toThrow();
  });

  it.each([false, true])('rejects malformed and mismatched v2 bounds, proxy=%s', (proxy) => {
    for (const changes of [
      { pricingDate: '2026-02-30' },
      { pricingDate: '2026-11-16' },
      { pricingDate: undefined },
      { extra: true },
      { bodySha256: 'invalid' },
      proxy ? { proxyCostEstimateUsd: 0 } : { costUpperBoundUsd: 0 },
    ]) {
      const { history, pricing } = fixture(false, 2, proxy);
      const entry = JSON.parse(history.journal[2].json);
      Object.assign(entry.event.bound, changes);
      if (changes.pricingDate === undefined && Object.hasOwn(changes, 'pricingDate')) {
        delete entry.event.bound.pricingDate;
      }
      history.journal[2] = strictV2Encode(entry);
      history.operationReceipts[2].journalSha256 = history.journal[2].sha256;
      expect(() => replayStrictV2Generations(history, { ...pricing, dates: [] })).toThrow();
    }
  });

  it('allows a legacy prefix but rejects missing evidence after pricing starts', () => {
    const { history, pricing } = fixture();
    history.journal.length = 1;
    history.operationReceipts.length = 1;
    const append = (generation: number, event: unknown) => {
      const operationId = `op-${history.journal.length + 1}`;
      const bytes = strictV2Encode({
        version: 2,
        rootId: 'root',
        generation,
        revision: history.journal.length + 1,
        operationId,
        previousSha256: history.journal.at(-1)?.sha256 ?? null,
        event,
      });
      history.journal.push(bytes);
      history.operationReceipts.push({ operationId, journalSha256: bytes.sha256 });
    };
    append(1, { type: 'drain', ownerPid: 99, processIdentity: 'owner', state: 'drained' });
    const cap = (JSON.parse(history.snapshot.json) as StrictV2Snapshot).run.root.cost_cap_usd;
    const admission = {
      type: 'resume_admitted',
      requestId: 'request-2',
      previewToken: 'preview-2',
      approvedCapUsd: cap,
    };
    append(2, admission);
    const evidence = createGenerationPricingEvidence(
      { rootId: 'root', generation: 2 },
      {
        provider: 'openai',
        model: 'gpt-6-astra',
        validFrom: date,
        validThrough: date,
        maxInputTokens: 300_000,
        maxOutputTokens: 10_000,
        cacheMode: 'included-in-input-no-storage',
      },
    );
    if (!evidence.ok) throw new Error('Missing pricing');
    const encoded = strictV2Encode(evidence.value);
    const mixed = {
      ...pricing,
      records: [{ rootId: 'root', generation: 2, evidence: encoded }],
      markers: [{ rootId: 'root', generation: 2, evidenceSha256: encoded.sha256 }],
      dates: [],
    };
    expect(replayStrictV2Generations(history, mixed).attempts).toHaveLength(2);
    append(2, { type: 'resume_abandoned' });
    append(3, { ...admission, requestId: 'request-3' });
    expect(() => replayStrictV2Generations(history, mixed)).toThrow();
  });

  it('retains legacy spend and applies new pricing to a later generation call', () => {
    try {
      const currentEntry = capabilityTable.get('gpt-6-astra')!;
      const originalRetainedEntries = pricingHistory.retainedStrictV2CatalogEntries;
      const retainedEntries = pricingHistory.retainedStrictV2CatalogEntries('gpt-6-astra');
      const legacyEntry = structuredClone(retainedEntries[0]!);
      legacyEntry.pricing = {
        schedules: [{ contextBands: [{ inputPerMTok: 100, outputPerMTok: 100 }] }],
      };
      vi.spyOn(pricingHistory, 'retainedStrictV2CatalogEntries').mockImplementation((model) =>
        model === 'gpt-6-astra'
          ? [...retainedEntries, legacyEntry]
          : originalRetainedEntries(model),
      );
      const originalPricing = currentEntry.pricing;
      const { db, input } = strictV2InitialFixture();
      let initial: ReturnType<typeof createGenerationPricingEvidence>;
      try {
        currentEntry.pricing = legacyEntry.pricing;
        initial = createGenerationPricingEvidence(
          { rootId: 'root', generation: 1 },
          {
            provider: 'openai',
            model: 'gpt-6-astra',
            validFrom: '2026-11-14',
            validThrough: '2026-11-14',
            maxInputTokens: 300_000,
            maxOutputTokens: 10_000,
            cacheMode: 'included-in-input-no-storage',
          },
        );
      } finally {
        currentEntry.pricing = originalPricing;
      }
      if (!initial.ok || initial.value.kind !== 'catalog-bound') throw new Error('Missing pricing');
      input.snapshot.pricing = {
        version: 'token-v1',
        inputUsdPerMillion: initial.value.policy.inputUsdPerMillion,
        outputUsdPerMillion: initial.value.policy.outputUsdPerMillion,
        policy: JSON.parse(strictV2Encode(initial.value.policy).json),
      };
      input.snapshot.run.pricing = input.snapshot.pricing;
      input.snapshot.run.provider.model = 'gpt-6-astra';
      input.snapshot.run.provider.maxTokens = 10_000;
      input.snapshot.run.root.started_at = '2026-11-14T12:00:00.000Z';
      input.snapshot.run.root.cost_cap_usd = 20;
      input.snapshot.run.children[0].cost_cap_usd = 20;
      input.snapshot.run.procedure.phases[0].turns.push({
        actor: 'a',
        act: 'second',
        when: 'true',
      });
      let history: StrictV2History;
      try {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-11-14T12:00:00.000Z'));
        db.prepare("UPDATE runs SET cost_cap_usd = 20 WHERE id IN ('root', 'child')").run();
        publishAcceptedActorHistory(db, input);
        history = adaptVerifiedStrictV2History(db, 'root');
      } finally {
        vi.useRealTimers();
        db.close();
      }
      const append = (event: unknown) => {
        const operationId = `op-${history.journal.length + 1}`;
        const bytes = strictV2Encode({
          version: 2,
          rootId: 'root',
          generation: 2,
          revision: history.journal.length + 1,
          operationId,
          previousSha256: history.journal.at(-1)?.sha256 ?? null,
          event,
        });
        history.journal.push(bytes);
        history.operationReceipts.push({ operationId, journalSha256: bytes.sha256 });
      };
      append({
        type: 'resume',
        requestId: 'request-2',
        previewToken: 'preview-2',
        approvedCapUsd: 20,
        ownerPid: 102,
        processIdentity: 'owner-102',
      });
      const evidence = createGenerationPricingEvidence(
        { rootId: 'root', generation: 2 },
        {
          provider: 'openai',
          model: 'gpt-6-astra',
          validFrom: date,
          validThrough: date,
          maxInputTokens: 300_000,
          maxOutputTokens: 10_000,
          cacheMode: 'included-in-input-no-storage',
        },
      );
      if (!evidence.ok || evidence.value.kind !== 'catalog-bound')
        throw new Error('Missing pricing');
      expect(initial.value.policy.inputUsdPerMillion).toBeGreaterThan(
        evidence.value.policy.inputUsdPerMillion,
      );
      expect(initial.value.policy.outputUsdPerMillion).toBeGreaterThan(
        evidence.value.policy.outputUsdPerMillion,
      );
      const encoded = strictV2Encode(evidence.value);
      const maximum = estimateHistoricalStrictV2Pricing(evidence.value.policy, {
        inputTokens: 300_000,
        outputTokens: 10_000,
        date,
      });
      if (!maximum.ok) throw new Error('Missing estimate');
      const observed = estimateHistoricalStrictV2Pricing(evidence.value.policy, {
        inputTokens: 2,
        outputTokens: 1,
        date,
      });
      if (!observed.ok) throw new Error('Missing observed estimate');
      const pricing: StrictV2GenerationPricingReplayContext = {
        records: [{ rootId: 'root', generation: 2, evidence: encoded }],
        markers: [{ rootId: 'root', generation: 2, evidenceSha256: encoded.sha256 }],
        dates: [],
        verifyDate: () => false,
      };
      const state = replayStrictV2Generations(history, pricing);
      const checkpoint = state.children.get('child')!;
      const machine = toMachine(state.snapshot.run, checkpoint);
      const turn = advanceTurn(machine)!;
      checkpoint.openTurn = openStrictTurn(turn, () => 2);
      checkpoint.machine = save(machine, 2);
      checkpoint.revision++;
      append({
        type: 'open',
        childId: 'child',
        preRevision: checkpoint.revision - 1,
        checkpointSha256: strictV2Encode(checkpoint).sha256,
      });
      checkpoint.openTurn.actors[0].progress = { state: 'dispatched', callId: 'call-2' };
      checkpoint.revision++;
      append({
        type: 'dispatch',
        childId: 'child',
        preRevision: checkpoint.revision - 1,
        actorIndex: 0,
        callId: 'call-2',
        bound: {
          version: 'strict-dispatch-bound-v2',
          bodySha256: 'a'.repeat(64),
          requestBytes: 100,
          costUpperBoundUsd: maximum.value.costUsd,
          pricingDate: date,
        },
        checkpointSha256: strictV2Encode(checkpoint).sha256,
      });
      const result = { content: 'second answer', actType: 'written' as const, isAiGenerated: true };
      const cost = {
        id: 'call-2',
        runId: 'child',
        timestamp: `${date}T12:00:00.000Z`,
        provider: 'openai',
        model: 'gpt-6-astra',
        inputTokens: 2,
        outputTokens: 1,
        costUsd: observed.value.costUsd,
      };
      checkpoint.openTurn.actors[0].progress = {
        state: 'succeeded',
        callId: 'call-2',
        result,
        costComplete: true,
      };
      checkpoint.revision++;
      append({
        type: 'success',
        childId: 'child',
        preRevision: checkpoint.revision - 1,
        actorIndex: 0,
        callId: 'call-2',
        result,
        cost,
        transcript: {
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
        },
        checkpointSha256: strictV2Encode(checkpoint).sha256,
      });
      const replayed = replayStrictV2Generations(history, pricing);
      expect(replayed.calls.map(({ generation, state: status }) => [generation, status])).toEqual([
        [1, 'committed'],
        [2, 'committed'],
      ]);
      expect(replayed.costs).toEqual([...history.costs, cost]);
      const legacyPricing = strictV2Encode({
        ...evidence.value,
        policy: {
          ...initial.value.policy,
          validFrom: date,
          validThrough: date,
        },
      });
      const alternateContext = {
        rootId: 'root',
        generation: 2,
        provider: 'openai',
        model: 'gpt-6-astra',
        record: { rootId: 'root', generation: 2, evidence: legacyPricing },
        marker: { rootId: 'root', generation: 2, evidenceSha256: legacyPricing.sha256 },
      };
      const alternateMaximum = estimateHistoricalStrictV2Pricing(
        {
          ...initial.value.policy,
          validFrom: date,
          validThrough: date,
        },
        { inputTokens: 300_000, outputTokens: 10_000, date },
      );
      const alternateObserved = estimateHistoricalStrictV2Pricing(
        {
          ...initial.value.policy,
          validFrom: date,
          validThrough: date,
        },
        { inputTokens: 2, outputTokens: 1, date },
      );
      if (!alternateMaximum.ok || !alternateObserved.ok) throw new Error('Missing legacy estimate');
      expect(cost.costUsd).toBeLessThan(alternateObserved.value.costUsd);
      const alternateBound = {
        version: 'strict-dispatch-bound-v2' as const,
        bodySha256: 'a'.repeat(64),
        requestBytes: 100,
        costUpperBoundUsd: alternateMaximum.value.costUsd,
        pricingDate: date,
      };
      expect(
        validGenerationPricingCall(alternateContext, {
          callId: 'call-2',
          childId: 'child',
          bound: alternateBound,
          cost,
        }),
      ).toBe(false);
      expect(
        validGenerationPricingCall(alternateContext, {
          callId: 'call-2',
          childId: 'child',
          bound: alternateBound,
          cost: { ...cost, costUsd: alternateObserved.value.costUsd },
        }),
      ).toBe(true);
      expect(() =>
        replayStrictV2Generations(history, {
          ...pricing,
          records: [{ rootId: 'root', generation: 2, evidence: legacyPricing }],
          markers: [{ rootId: 'root', generation: 2, evidenceSha256: legacyPricing.sha256 }],
        }),
      ).toThrow();
      const changed = strictV2Decode(history.journal.at(-1)!) as { event: { cost: typeof cost } };
      changed.event.cost.costUsd = 0;
      const bytes = strictV2Encode(changed);
      history.journal[history.journal.length - 1] = bytes;
      history.operationReceipts[history.operationReceipts.length - 1].journalSha256 = bytes.sha256;
      expect(() => replayStrictV2Generations(history, pricing)).toThrow();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('rejects a bound below generation pricing even when legacy replay accepts it', () => {
    const { history, pricing } = fixture();
    const entry = JSON.parse(history.journal[2].json);
    entry.event.bound.costUpperBoundUsd = 0;
    history.journal[2] = strictV2Encode(entry);
    history.operationReceipts[2].journalSha256 = history.journal[2].sha256;
    const dates = [{ ...pricing.dates[0], journalSha256: history.journal[2].sha256 }];
    expect(() => replayStrictV2Generations(history)).not.toThrow();
    expect(() => replayStrictV2Generations(history, { ...pricing, dates })).toThrow();
  });

  it.each([1, 2] as const)('checks success against its v%s dispatch date and bound', (version) => {
    const { history, pricing: originalPricing } = fixture(false, version);
    const pricing = version === 2 ? { ...originalPricing, dates: [] } : originalPricing;
    const state = replayStrictV2Generations(history, pricing);
    const checkpoint = state.children.get('child')!;
    const result = { content: 'answer', actType: 'written' as const, isAiGenerated: true };
    const cost = {
      id: 'call',
      runId: 'child',
      timestamp: `${date}T12:00:00.000Z`,
      provider: 'openai',
      model: 'gpt-6-astra',
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    };
    const transcript = {
      id: 'strict:call',
      run_id: 'child',
      sequence_number: 1,
      actor: 'a',
      act_type: 'written' as const,
      content: result.content,
      is_ai_generated: true,
      phase_id: 'phase',
      turn_act: 'plea',
      timestamp: cost.timestamp,
    };
    checkpoint.openTurn!.actors[0].progress = {
      state: 'succeeded',
      callId: 'call',
      result,
      costComplete: true,
    };
    checkpoint.revision++;
    const event = {
      type: 'success',
      childId: 'child',
      preRevision: 3,
      actorIndex: 0,
      callId: 'call',
      result,
      cost,
      transcript,
      checkpointSha256: strictV2Encode(checkpoint).sha256,
    };
    const entry = {
      version: 2,
      rootId: 'root',
      generation: 1,
      revision: 4,
      operationId: 'op-4',
      previousSha256: history.journal[2].sha256,
      event,
    };
    const bytes = strictV2Encode(entry);
    history.journal.push(bytes);
    history.operationReceipts.push({ operationId: 'op-4', journalSha256: bytes.sha256 });
    expect(replayStrictV2Generations(history, pricing).calls[0].state).toBe('committed');
    event.cost.timestamp = '2026-11-16T12:00:00.000Z';
    event.transcript.timestamp = event.cost.timestamp;
    const changed = strictV2Encode(entry);
    history.journal[3] = changed;
    history.operationReceipts[3].journalSha256 = changed.sha256;
    expect(() => replayStrictV2Generations(history, pricing)).toThrow();
  });
});
