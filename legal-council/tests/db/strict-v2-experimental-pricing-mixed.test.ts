import type Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordGenerationPricingEvidence } from '../../src/db/generation-pricing-evidence.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { adaptExperimentalPersistedGenerationPricing } from '../../src/services/strict-v2-experimental-pricing.js';
import { collectStrictV2RawHistoryWithPricing } from '../../src/db/strict-v2-history.js';
import { appendStrictV2Event } from '../../src/db/strict-v2-journal.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { strictV2SettlementReplay } from '../../src/db/strict-v2-settlement-replay.js';
import { settleExperimentalStrictV2PricedInterruption } from '../../src/db/strict-v2-priced-interruption-settlement.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { GENERATION_PRICING_EVIDENCE_SQL } from '../../src/db/generation-pricing-evidence-schema.js';
import {
  createGenerationPricingEvidence,
  validateGenerationPricingEvidence,
} from '../../src/engine/generation-pricing-evidence.js';
import { advanceTurn, completeTurn, turnKey } from '../../src/engine/state-machine.js';
import { estimateHistoricalStrictV2Pricing } from '../../src/engine/strict-v2-pricing.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { save, toMachine } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import type { ChildCheckpoint } from '../../src/types/run-store.js';
import type { StrictV2PersistedGenerationPricingContract } from '../../src/types/strict-v2-replay-contract.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';
import { restoreStrictV2Protections } from './strict-v2-test-protections.js';

const date = '2026-11-15';
const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};
const generations = { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory };
const contract: StrictV2PersistedGenerationPricingContract = {
  validateEvidence: (evidence, identity) =>
    validateGenerationPricingEvidence(evidence, identity).ok,
  verify: (history, compatibility, pricing) =>
    verifyStrictV2GenerationHistory(history, compatibility, {
      ...pricing,
      dates: [],
      verifyDate: () => false,
    }),
};

function addResume(db: Database.Database, digest: string): void {
  const approval = {
    version: 2,
    rootId: 'root',
    requestId: 'request-2',
    previewToken: 'preview-2',
    approvedCapUsd: 20,
    confirmCost: true,
    acknowledgeUncertainCharges: true,
  };
  const receipt = {
    approval,
    decision: 'accepted',
    code: 'accepted',
    generation: 2,
    decidedAt: 'later',
  };
  const approvalBytes = strictV2Encode(approval);
  const receiptBytes = strictV2Encode(receipt);
  strictV2Write(db, () => {
    db.prepare("UPDATE runs SET status = 'running', owner_pid = ? WHERE id = 'root'").run(
      process.pid,
    );
    db.prepare(
      "INSERT INTO strict_v2_attempts VALUES ('root', 2, ?, 'owner-2', 'nonce-2', 'active', 'later', NULL)",
    ).run(process.pid);
    db.prepare('INSERT INTO strict_v2_resume_decisions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'root',
      approval.requestId,
      Buffer.from(approvalBytes.json),
      approvalBytes.sha256,
      'accepted',
      'accepted',
      Buffer.from(receiptBytes.json),
      receiptBytes.sha256,
      2,
      'later',
    );
    db.prepare("UPDATE strict_v2_roots SET active_generation = 2 WHERE root_id = 'root'").run();
    appendStrictV2Event(
      db,
      {
        rootId: 'root',
        generation: 2,
        workerPid: process.pid,
        processIdentity: 'owner-2',
        handshakeNonceId: 'nonce-2',
        operationId: 'resume-2',
        kind: 'resume',
        arguments: {
          requestId: approval.requestId,
          previewToken: approval.previewToken,
          approvedCapUsd: approval.approvedCapUsd,
          generationPricingSha256: digest,
        },
        createdAt: 'later',
      },
      null,
    );
  });
}

function mixedFixture(
  options: {
    settle?: boolean;
    optIn?: boolean;
    priorDay?: boolean;
    path?: string;
    legacyBound?: boolean;
  } = {},
) {
  const { db, input } = strictV2InitialFixture(options.path);
  const created = createGenerationPricingEvidence(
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
  if (!created.ok || created.value.kind !== 'catalog-bound') throw new Error('Missing pricing');
  const policy = created.value.policy;
  const priorPricing = options.priorDay
    ? createGenerationPricingEvidence(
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
      )
    : created;
  if (!priorPricing.ok || priorPricing.value.kind !== 'catalog-bound')
    throw new Error('Missing snapshot pricing');
  const snapshotPolicy = priorPricing.value.policy;
  const pricing = {
    version: 'token-v1' as const,
    inputUsdPerMillion: snapshotPolicy.inputUsdPerMillion,
    outputUsdPerMillion: snapshotPolicy.outputUsdPerMillion,
    policy: JSON.parse(strictV2Encode(snapshotPolicy).json),
  };
  input.snapshot.pricing = pricing;
  input.snapshot.run.pricing = pricing;
  input.snapshot.run.root.started_at = `${snapshotPolicy.validFrom}T00:00:00.000Z`;
  input.snapshot.run.root.cost_cap_usd = 20;
  input.snapshot.run.children[0].cost_cap_usd = 20;
  input.snapshot.run.provider.model = policy.model;
  input.snapshot.run.provider.maxTokens = policy.maxOutputTokens;
  input.snapshot.run.procedure.phases[0].turns.push({
    actor: 'a',
    act: 'second',
    when: 'true',
  });
  db.prepare("UPDATE runs SET cost_cap_usd = 20 WHERE id IN ('root', 'child')").run();
  if (options.priorDay) vi.setSystemTime(new Date('2026-11-14T12:00:00.000Z'));
  publishAcceptedActorHistory(
    db,
    input,
    options.legacyBound
      ? {
          version: 'strict-dispatch-bound-v1',
          bodySha256: 'a'.repeat(64),
          requestBytes: 100,
          costUpperBoundUsd: 19,
        }
      : undefined,
  );
  if (options.priorDay) vi.setSystemTime(new Date(`${date}T12:00:00.000Z`));
  addResume(db, strictV2Encode(created.value).sha256);
  strictV2Write(db, () =>
    recordGenerationPricingEvidence(db, {
      rootId: 'root',
      generation: 2,
      evidence: created.value,
    }),
  );
  const row = db.prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints').get() as {
    checkpoint_bytes: Buffer;
  };
  const checkpoint = JSON.parse(row.checkpoint_bytes.toString()) as ChildCheckpoint;
  const machine = toMachine(input.snapshot.run, checkpoint);
  const turn = advanceTurn(machine);
  if (!turn) throw new Error('Missing second turn');
  const owner = { pid: process.pid, processIdentity: 'owner-2', handshakeId: 'nonce-2' };
  const writes = strictV2WorkerWrites({
    db,
    generation: 2,
    processIdentity: 'owner-2',
    handshakeNonceId: 'nonce-2',
    ...(options.optIn ? { settlementPricing: { compatibility: binding, contract } } : {}),
  });
  const write = (expectedRevision: number) => ({
    lease: { rootId: 'root', epoch: 2 },
    childId: 'child',
    expectedRevision,
  });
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
  writes.openTurn(
    owner,
    write(checkpoint.revision),
    save(machine, checkpoint.machine.turnsTaken + 1),
    openStrictTurn(turn, () => 2),
  );
  writes.dispatchActor(owner, write(checkpoint.revision + 1), 0, 'call-2', {
    version: 'strict-dispatch-bound-v2',
    bodySha256: 'a'.repeat(64),
    requestBytes: 100,
    costUpperBoundUsd: maximum.value.costUsd,
    pricingDate: date,
  });
  const settle = () =>
    writes.actorSucceeded(
      owner,
      write(checkpoint.revision + 2),
      0,
      'call-2',
      { content: 'second answer', actType: 'written', isAiGenerated: true },
      {
        id: 'call-2',
        runId: 'child',
        provider: 'openai',
        model: policy.model,
        inputTokens: 2,
        outputTokens: 1,
        costUsd: observed.value.costUsd,
      },
      true,
    );
  if (options.settle !== false) settle();
  return {
    db,
    run: input.snapshot.run,
    evidence: created.value,
    cost: observed.value.costUsd,
    settle,
  };
}

describe('experimental persisted mixed-generation pricing', () => {
  it('settles a clean interruption with an earlier unpriced legacy bound', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${date}T12:00:00.000Z`));
    const directory = mkdtempSync(join(tmpdir(), 'priced-mixed-interruption-'));
    let db: Database.Database | undefined;
    try {
      const fixture = mixedFixture({ path: join(directory, 'history.sqlite'), legacyBound: true });
      db = fixture.db;
      const owner = { pid: process.pid, processIdentity: 'owner-2', handshakeId: 'nonce-2' };
      const writes = strictV2WorkerWrites({
        db,
        generation: 2,
        processIdentity: owner.processIdentity,
        handshakeNonceId: owner.handshakeId,
      });
      const row = db.prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints').get() as {
        checkpoint_bytes: Buffer;
      };
      const checkpoint = JSON.parse(row.checkpoint_bytes.toString()) as ChildCheckpoint;
      const machine = toMachine(fixture.run, checkpoint);
      if (!checkpoint.openTurn) throw new Error('Missing open turn');
      completeTurn(
        machine,
        checkpoint.openTurn.phaseId,
        turnKey(checkpoint.openTurn.turn.act, checkpoint.openTurn.roundIndex ?? undefined),
        'second answer',
      );
      writes.checkpointTurn(
        owner,
        {
          lease: { rootId: 'root', epoch: 2 },
          childId: 'child',
          expectedRevision: checkpoint.revision,
        },
        save(machine, checkpoint.machine.turnsTaken),
      );
      publishStrictV2Drain(db, {
        rootId: 'root',
        generation: 2,
        workerPid: process.pid,
        processIdentity: owner.processIdentity,
        handshakeNonceId: owner.handshakeId,
        transportDrained: true,
      });
      const child = spawnSync(process.execPath, ['-e', '']);
      if (child.status !== 0 || !child.pid) throw new Error('Unable to create exited worker');
      db.exec(`DROP TRIGGER strict_v2_attempt_identity_immutable;
        DROP TRIGGER strict_v2_journal_no_update;
        DROP TRIGGER strict_v2_operation_receipts_no_update`);
      db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(child.pid);
      db.prepare('UPDATE strict_v2_attempts SET worker_pid = ? WHERE generation = 2').run(
        child.pid,
      );
      const rows = db
        .prepare('SELECT operation_id, arguments_bytes FROM strict_v2_journal WHERE generation = 2')
        .all() as {
        operation_id: string;
        arguments_bytes: Buffer;
      }[];
      for (const row of rows) {
        const envelope = JSON.parse(row.arguments_bytes.toString()) as Record<string, unknown>;
        envelope.workerPid = child.pid;
        const encoded = strictV2Encode(envelope);
        db.prepare(
          'UPDATE strict_v2_journal SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = ?',
        ).run(Buffer.from(encoded.json), encoded.sha256, row.operation_id);
        db.prepare(
          'UPDATE strict_v2_operation_receipts SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = ?',
        ).run(Buffer.from(encoded.json), encoded.sha256, row.operation_id);
      }
      restoreStrictV2Protections(db, [
        'strict_v2_attempt_identity_immutable',
        'strict_v2_journal_no_update',
        'strict_v2_operation_receipts_no_update',
      ]);
      const result = settleExperimentalStrictV2PricedInterruption(
        db,
        {
          rootId: 'root',
          generation: 2,
          workerPid: child.pid,
          processIdentity: owner.processIdentity,
          handshakeNonceId: owner.handshakeId,
        },
        binding,
        contract,
        'direct',
      );
      expect(result.status).toBe('errored');
      expect(result.spendUsd).toBeGreaterThan(fixture.cost);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'child'").pluck().get()).toBe(
        'running',
      );
      expect(db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(0);
    } finally {
      db?.close();
      rmSync(directory, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('replays legacy and priced calls with their persisted projections', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${date}T12:00:00.000Z`));
    let db: Database.Database | undefined;
    try {
      const fixture = mixedFixture();
      db = fixture.db;
      const before = collectStrictV2RawHistoryWithPricing(db, 'root');
      const adapted = adaptExperimentalPersistedGenerationPricing(db, 'root', binding);
      expect(adapted.admissionAllowed).toBe(false);
      expect(adapted.records).toEqual([
        { rootId: 'root', generation: 2, evidence: strictV2Encode(fixture.evidence) },
      ]);
      expect(adapted.state.calls.map(({ generation, state }) => [generation, state])).toEqual([
        [1, 'committed'],
        [2, 'committed'],
      ]);
      expect(adapted.history.costs).toHaveLength(2);
      expect(adapted.history.costs[1]).toMatchObject({ id: 'call-2', costUsd: fixture.cost });
      expect(adapted.history.transcripts).toHaveLength(2);
      expect(adapted.history.transcripts[1]).toMatchObject({ id: 'strict:call-2' });
      expect(adapted.history.root.spendUsd).toBe(
        adapted.history.costs.reduce((sum, cost) => sum + cost.costUsd, 0),
      );
      expect(collectStrictV2RawHistoryWithPricing(db, 'root')).toEqual(before);
    } finally {
      db?.close();
      vi.useRealTimers();
    }
  });

  it('uses verified generation pricing for actor settlement, but not by default', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${date}T12:00:00.000Z`));
    let db: Database.Database | undefined;
    try {
      const fixture = mixedFixture({ settle: false, optIn: true, priorDay: true });
      db = fixture.db;
      const original = strictV2WorkerWrites({
        db,
        generation: 2,
        processIdentity: 'owner-2',
        handshakeNonceId: 'nonce-2',
      });
      const checkpoint = db
        .prepare('SELECT child_revision FROM strict_v2_checkpoints')
        .pluck()
        .get();
      const owner = { pid: process.pid, processIdentity: 'owner-2', handshakeId: 'nonce-2' };
      const write = {
        lease: { rootId: 'root', epoch: 2 },
        childId: 'child',
        expectedRevision: Number(checkpoint),
      };
      const result = { content: 'second answer', actType: 'written' as const, isAiGenerated: true };
      const cost = {
        id: 'call-2',
        runId: 'child',
        provider: 'openai',
        model: fixture.evidence.policy.model,
        inputTokens: 2,
        outputTokens: 1,
        costUsd: fixture.cost,
      };
      expect(() => original.actorSucceeded(owner, write, 0, 'call-2', result, cost, true)).toThrow(
        'Strict v2 settlement outside pricing window',
      );
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'success'")
          .pluck()
          .get(),
      ).toBe(1);
      expect(fixture.settle().checkpoint.openTurn?.actors[0].progress.state).toBe('succeeded');
      expect(
        adaptExperimentalPersistedGenerationPricing(db, 'root', binding).state.calls.at(-1)?.state,
      ).toBe('committed');
    } finally {
      db?.close();
      vi.useRealTimers();
    }
  });

  it('rejects unmarked evidence without changing the in-flight actor', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${date}T12:00:00.000Z`));
    let db: Database.Database | undefined;
    try {
      const fixture = mixedFixture({ settle: false, optIn: true });
      db = fixture.db;
      db.exec('DROP TRIGGER strict_v2_generation_pricing_evidence_no_delete');
      db.exec('DELETE FROM strict_v2_generation_pricing_evidence');
      const trigger = GENERATION_PRICING_EVIDENCE_SQL.match(
        /CREATE TRIGGER strict_v2_generation_pricing_evidence_no_delete[\s\S]*?END;/,
      );
      if (!trigger) throw new Error('Missing evidence trigger');
      db.exec(trigger[0]);
      const before = collectStrictV2RawHistoryWithPricing(db, 'root');
      expect(fixture.settle).toThrow();
      expect(collectStrictV2RawHistoryWithPricing(db, 'root')).toEqual(before);
    } finally {
      db?.close();
      vi.useRealTimers();
    }
  });

  it('opts settlement replay into verified pricing while retaining independent cost checks', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${date}T12:00:00.000Z`));
    let db: Database.Database | undefined;
    try {
      const fixture = mixedFixture();
      db = fixture.db;
      const owner = { pid: process.pid, processIdentity: 'owner-2', handshakeId: 'nonce-2' };
      const writes = strictV2WorkerWrites({
        db,
        generation: 2,
        processIdentity: owner.processIdentity,
        handshakeNonceId: owner.handshakeId,
      });
      const row = db.prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints').get() as {
        checkpoint_bytes: Buffer;
      };
      const checkpoint = JSON.parse(row.checkpoint_bytes.toString()) as ChildCheckpoint;
      const machine = toMachine(fixture.run, checkpoint);
      if (!checkpoint.openTurn) throw new Error('Missing open turn');
      completeTurn(
        machine,
        checkpoint.openTurn.phaseId,
        turnKey(checkpoint.openTurn.turn.act, checkpoint.openTurn.roundIndex ?? undefined),
        'second answer',
      );
      writes.checkpointTurn(
        owner,
        {
          lease: { rootId: 'root', epoch: 2 },
          childId: 'child',
          expectedRevision: checkpoint.revision,
        },
        save(machine, checkpoint.machine.turnsTaken),
      );
      const activeDb = db;
      strictV2Write(activeDb, () => {
        appendStrictV2Event(
          activeDb,
          {
            rootId: 'root',
            generation: 2,
            workerPid: owner.pid,
            processIdentity: owner.processIdentity,
            handshakeNonceId: owner.handshakeId,
            operationId: 'drain-2',
            kind: 'drain',
            arguments: { state: 'drained' },
            createdAt: 'later',
          },
          null,
        );
        activeDb.exec(
          "UPDATE strict_v2_attempts SET state = 'draining' WHERE generation = 2; UPDATE strict_v2_attempts SET state = 'drained', ended_at = 'later' WHERE generation = 2",
        );
      });
      const before = collectStrictV2RawHistoryWithPricing(db, 'root');
      expect(() => strictV2SettlementReplay(db!, 'root', generations, binding, 'direct')).toThrow();
      expect(() =>
        strictV2SettlementReplay(db!, 'root', generations, binding, 'direct', contract),
      ).toThrow('Strict v2 settlement history invalid');
      expect(collectStrictV2RawHistoryWithPricing(db, 'root')).toEqual(before);
    } finally {
      db?.close();
      vi.useRealTimers();
    }
  });

  it.each([
    [
      'second-generation operation receipt',
      "DROP TRIGGER strict_v2_operation_receipts_no_update; UPDATE strict_v2_operation_receipts SET arguments_sha256 = '0000000000000000000000000000000000000000000000000000000000000000' WHERE operation_id = 'resume-2'",
    ],
    [
      'second-generation cost projection',
      "UPDATE cost_events SET cost_usd = cost_usd + 1 WHERE id = 'call-2'",
    ],
    [
      'second-generation transcript projection',
      "UPDATE transcripts SET content = 'tampered' WHERE id = 'strict:call-2'",
    ],
    [
      'second-generation dispatch receipt',
      "DROP TRIGGER strict_v2_call_receipts_no_delete; DELETE FROM strict_v2_call_receipts WHERE call_id = 'call-2' AND phase = 'dispatch'",
    ],
    [
      'second-generation evidence integrity',
      "DROP TRIGGER strict_v2_generation_pricing_evidence_no_update; UPDATE strict_v2_generation_pricing_evidence SET evidence_sha256 = '0000000000000000000000000000000000000000000000000000000000000000' WHERE generation = 2; CREATE TRIGGER strict_v2_generation_pricing_evidence_no_update BEFORE UPDATE ON strict_v2_generation_pricing_evidence BEGIN SELECT RAISE(ABORT, 'generation pricing evidence is append-only'); END",
    ],
  ])('rejects tampered %s', (_label, mutation) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${date}T12:00:00.000Z`));
    let db: Database.Database | undefined;
    try {
      db = mixedFixture().db;
      expect(() => adaptExperimentalPersistedGenerationPricing(db!, 'root', binding)).not.toThrow();
      db.exec(mutation);
      expect(() => adaptExperimentalPersistedGenerationPricing(db!, 'root', binding)).toThrow();
    } finally {
      db?.close();
      vi.useRealTimers();
    }
  });
});
