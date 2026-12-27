import type Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { recordGenerationPricingEvidence } from '../../src/db/generation-pricing-evidence.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { collectStrictV2RawHistoryWithPricing } from '../../src/db/strict-v2-history.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import {
  createStrictV2WorkerReadStore,
  createStrictV2WorkerStore,
} from '../../src/db/strict-v2-store.js';
import { verifyStrictV2InFlight } from '../../src/db/strict-v2-store-inflight.js';
import {
  createGenerationPricingEvidence,
  validateGenerationPricingEvidence,
} from '../../src/engine/generation-pricing-evidence.js';
import { advanceTurn, createMachineState } from '../../src/engine/state-machine.js';
import { estimateHistoricalStrictV2Pricing } from '../../src/engine/strict-v2-pricing.js';
import {
  initialStrictV2Replay,
  validateStrictV2ActiveHistory,
} from '../../src/engine/strict-validator-v2.js';
import { replayStrictV2Event } from '../../src/engine/strict-validator-v2-replay.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { strictV2Decode, strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type {
  StrictV2ReplayContract,
  StrictV2WorkerGenerationPricingContract,
} from '../../src/types/strict-v2-replay-contract.js';
import { strictV2InitialFixture } from './strict-v2-accepted-fixture.js';
import { restoreStrictV2Protections } from './strict-v2-test-protections.js';

const date = new Date().toISOString().slice(0, 10);
const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};
const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
const write = (expectedRevision: number) => ({
  lease: { rootId: 'root', epoch: 1 },
  childId: 'child',
  expectedRevision,
});

function contracts(
  policy?: StrictV2WorkerGenerationPricingContract['validate'],
): StrictV2ReplayContract {
  return {
    initial: initialStrictV2Replay,
    replay: replayStrictV2Event,
    validate: validateStrictV2ActiveHistory,
    generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
    generationPricing: {
      validateEvidence: (evidence, identity) =>
        validateGenerationPricingEvidence(evidence, identity).ok,
      verify: (history, compatibility, pricing) =>
        verifyStrictV2GenerationHistory(history, compatibility, {
          ...pricing,
          dates: [],
          verifyDate: () => false,
        }),
      validate:
        policy ??
        ((history, compatibility, context, pricing) =>
          validateStrictV2GenerationPolicy(history, compatibility, context, {
            ...pricing,
            dates: [],
            verifyDate: () => false,
          })),
    },
    validateGenerations: validateStrictV2GenerationPolicy,
  };
}

function fixture() {
  const { db, input } = strictV2InitialFixture();
  const created = createGenerationPricingEvidence(
    { rootId: 'root', generation: 1 },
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
  if (!created.ok || created.value.kind !== 'catalog-bound') throw new Error('Missing pricing');
  const policy = created.value.policy;
  const pricing = {
    version: 'token-v1' as const,
    inputUsdPerMillion: policy.inputUsdPerMillion,
    outputUsdPerMillion: policy.outputUsdPerMillion,
    policy: JSON.parse(strictV2Encode(policy).json),
  };
  input.snapshot.pricing = pricing;
  input.snapshot.run.pricing = pricing;
  input.snapshot.run.root.started_at = `${date}T00:00:00.000Z`;
  input.snapshot.run.root.cost_cap_usd = 20;
  input.snapshot.run.children[0].cost_cap_usd = 20;
  input.snapshot.run.provider.model = policy.model;
  input.snapshot.run.provider.maxTokens = policy.maxOutputTokens;
  db.prepare("UPDATE runs SET cost_cap_usd = 20 WHERE id IN ('root', 'child')").run();
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  strictV2Write(db, () =>
    recordGenerationPricingEvidence(db, {
      rootId: 'root',
      generation: 1,
      evidence: created.value,
    }),
  );
  const row = db
    .prepare(
      "SELECT arguments_bytes, arguments_sha256 FROM strict_v2_journal WHERE operation_id = 'launch'",
    )
    .get() as {
    arguments_bytes: Buffer;
    arguments_sha256: string;
  };
  const envelope = strictV2Decode({
    json: row.arguments_bytes.toString('utf8'),
    sha256: row.arguments_sha256,
  }) as {
    arguments: Record<string, unknown>;
  };
  envelope.arguments.generationPricingSha256 = strictV2Encode(created.value).sha256;
  const marked = strictV2Encode(envelope);
  db.exec(
    'DROP TRIGGER strict_v2_journal_no_update; DROP TRIGGER strict_v2_operation_receipts_no_update',
  );
  db.prepare(
    "UPDATE strict_v2_journal SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = 'launch'",
  ).run(Buffer.from(marked.json), marked.sha256);
  db.prepare(
    "UPDATE strict_v2_operation_receipts SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = 'launch'",
  ).run(Buffer.from(marked.json), marked.sha256);
  restoreStrictV2Protections(db, [
    'strict_v2_journal_no_update',
    'strict_v2_operation_receipts_no_update',
  ]);
  const maximum = estimateHistoricalStrictV2Pricing(policy, {
    inputTokens: policy.maxInputTokens,
    outputTokens: policy.maxOutputTokens,
    date,
  });
  const observed = estimateHistoricalStrictV2Pricing(policy, {
    inputTokens: 2,
    outputTokens: 1,
    date,
  });
  if (!maximum.ok || !observed.ok) throw new Error('Missing estimate');
  return {
    db,
    input,
    evidence: created.value,
    maximum: maximum.value.costUsd,
    observed: observed.value.costUsd,
  };
}

function worker(
  db: Database.Database,
  replay: StrictV2ReplayContract,
  scope = binding.credentialScope,
) {
  return createStrictV2WorkerStore(
    {
      db,
      generation: 1,
      processIdentity: owner.processIdentity,
      handshakeNonceId: owner.handshakeId,
    },
    { ...binding, credentialScope: scope },
    owner,
    replay,
  );
}

function openAndDispatch(data: ReturnType<typeof fixture>, replay: StrictV2ReplayContract) {
  const { store, writes } = worker(data.db, replay);
  const machine = createMachineState(
    data.input.snapshot.run.procedure,
    data.input.snapshot.run.root.profile,
    [],
  );
  machine.status = 'running';
  const turn = advanceTurn(machine);
  if (!turn) throw new Error('Missing turn');
  store.openTurn(
    write(1),
    save(machine, 1),
    openStrictTurn(turn, () => 1),
  );
  const dispatched = writes.dispatchActor(owner, write(2), 0, 'call', {
    version: 'strict-dispatch-bound-v2',
    bodySha256: 'a'.repeat(64),
    requestBytes: 100,
    costUpperBoundUsd: data.maximum,
    pricingDate: date,
  });
  expect(dispatched.kind).toBe('created');
  return { store, writes };
}

function withoutPricing(replay: StrictV2ReplayContract): StrictV2ReplayContract {
  const { generationPricing: _generationPricing, ...legacy } = replay;
  return legacy;
}

describe('experimental generation-priced strict v2 store', () => {
  it('requires explicit opt-in for active reads and passes verified evidence to the policy', () => {
    const data = fixture();
    try {
      const seen = vi.fn<StrictV2WorkerGenerationPricingContract['validate']>(
        (history, compatibility, context, pricing) =>
          validateStrictV2GenerationPolicy(
            history,
            compatibility,
            context,
            pricing && {
              ...pricing,
              dates: [],
              verifyDate: () => false,
            },
          ),
      );
      const replay = contracts(seen);
      const before = collectStrictV2RawHistoryWithPricing(data.db, 'root');
      const legacy = createStrictV2WorkerReadStore(data.db, binding, withoutPricing(replay));
      expect(() => legacy.load('root')).toThrow();
      expect(() => legacy.readTranscript('child')).toThrow();
      expect(() => legacy.readCostEvents('child')).toThrow();
      const store = createStrictV2WorkerReadStore(data.db, binding, replay);
      expect(store.load('root')).toMatchObject({
        recordedSpendUsd: 0,
        children: [{ childId: 'child' }],
      });
      expect(store.readTranscript('child')).toEqual([]);
      expect(store.readCostEvents('child')).toEqual([]);
      expect(seen).toHaveBeenCalledWith(
        expect.anything(),
        binding,
        { mode: 'active' },
        {
          records: [{ rootId: 'root', generation: 1, evidence: strictV2Encode(data.evidence) }],
          markers: [
            { rootId: 'root', generation: 1, evidenceSha256: strictV2Encode(data.evidence).sha256 },
          ],
        },
      );
      expect(collectStrictV2RawHistoryWithPricing(data.db, 'root')).toEqual(before);
    } finally {
      data.db.close();
    }
  });

  it('verifies in-flight pricing and commits a valid priced success', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${date}T12:00:00.000Z`));
    const data = fixture();
    try {
      const modes: string[] = [];
      const replay = contracts((history, compatibility, context, pricing) => {
        modes.push(context.mode);
        expect(pricing?.records).toHaveLength(1);
        return validateStrictV2GenerationPolicy(
          history,
          compatibility,
          context,
          pricing && {
            ...pricing,
            dates: [],
            verifyDate: () => false,
          },
        );
      });
      const { store } = openAndDispatch(data, replay);
      expect(modes).toContain('in-flight');
      const before = collectStrictV2RawHistoryWithPricing(data.db, 'root');
      data.db.transaction(() => {
        expect(() =>
          verifyStrictV2InFlight(data.db, 'root', binding, 'call', replay),
        ).not.toThrow();
        expect(() =>
          verifyStrictV2InFlight(data.db, 'root', binding, 'call', withoutPricing(replay)),
        ).toThrow();
        expect(() => verifyStrictV2InFlight(data.db, 'root', binding, 'wrong', replay)).toThrow();
      })();
      expect(collectStrictV2RawHistoryWithPricing(data.db, 'root')).toEqual(before);
      store.actorSucceeded(
        write(3),
        0,
        'call',
        { content: 'answer', actType: 'written', isAiGenerated: true },
        {
          id: 'call',
          runId: 'child',
          provider: 'openai',
          model: 'gpt-6-astra',
          inputTokens: 2,
          outputTokens: 1,
          costUsd: data.observed,
        },
        true,
      );
      expect(store.load('root')?.recordedSpendUsd).toBe(data.observed);
      expect(store.readTranscript('child')).toMatchObject([{ content: 'answer' }]);
      expect(store.readCostEvents('child')).toMatchObject([
        { cost_usd: data.observed, total_tokens: 3 },
      ]);
    } finally {
      data.db.close();
      vi.useRealTimers();
    }
  });

  it.each(['reject', 'wrong spend', 'missing policy'] as const)(
    'fails closed for %s policy on active reads',
    (kind) => {
      const data = fixture();
      try {
        const replay = contracts(() =>
          kind === 'reject' ? { ok: false } : { ok: true, spendUsd: 1 },
        );
        if (kind === 'missing policy') {
          Object.assign(replay.generationPricing!, { validate: undefined });
        }
        const before = collectStrictV2RawHistoryWithPricing(data.db, 'root');
        expect(() => createStrictV2WorkerReadStore(data.db, binding, replay).load('root')).toThrow(
          /generation.*policy/,
        );
        expect(collectStrictV2RawHistoryWithPricing(data.db, 'root')).toEqual(before);
      } finally {
        data.db.close();
      }
    },
  );

  it('rejects a failed in-flight policy without writing a settlement', () => {
    const data = fixture();
    try {
      const replay = contracts();
      openAndDispatch(data, replay);
      const rejected = contracts((history, compatibility, context, pricing) =>
        context.mode === 'in-flight'
          ? { ok: false }
          : validateStrictV2GenerationPolicy(
              history,
              compatibility,
              context,
              pricing && { ...pricing, dates: [], verifyDate: () => false },
            ),
      );
      const before = collectStrictV2RawHistoryWithPricing(data.db, 'root');
      expect(() =>
        worker(data.db, rejected).store.actorFailed(write(3), 0, 'call', 'failed', null),
      ).toThrow(/generation policy/);
      expect(collectStrictV2RawHistoryWithPricing(data.db, 'root')).toEqual(before);
      expect(() =>
        worker(data.db, replay, 'other').store.actorFailed(write(3), 0, 'call', 'failed', null),
      ).toThrow();
      expect(collectStrictV2RawHistoryWithPricing(data.db, 'root')).toEqual(before);
    } finally {
      data.db.close();
    }
  });

  it('rejects malformed pricing evidence before reads or in-flight writes', () => {
    const data = fixture();
    try {
      const replay = contracts();
      openAndDispatch(data, replay);
      const trigger = data.db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'strict_v2_generation_pricing_evidence_no_update'",
        )
        .get() as { sql: string };
      data.db.exec(
        "DROP TRIGGER strict_v2_generation_pricing_evidence_no_update; UPDATE strict_v2_generation_pricing_evidence SET evidence_sha256 = '0000000000000000000000000000000000000000000000000000000000000000'",
      );
      data.db.exec(trigger.sql);
      const before = collectStrictV2RawHistoryWithPricing(data.db, 'root');
      expect(() => createStrictV2WorkerReadStore(data.db, binding, replay).load('root')).toThrow();
      expect(() =>
        worker(data.db, replay).store.actorFailed(write(3), 0, 'call', 'failed', null),
      ).toThrow();
      expect(collectStrictV2RawHistoryWithPricing(data.db, 'root')).toEqual(before);
    } finally {
      data.db.close();
    }
  });
});
