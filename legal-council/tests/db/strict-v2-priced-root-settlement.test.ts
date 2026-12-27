import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { recordGenerationPricingEvidence } from '../../src/db/generation-pricing-evidence.js';
import { setAppState } from '../../src/db/app-state.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import {
  settleExperimentalStrictV2PricedOutcome,
  settleExperimentalStrictV2PricedRoot,
} from '../../src/db/strict-v2-priced-root-settlement.js';
import { settleExperimentalStrictV2PricedInterruption } from '../../src/db/strict-v2-priced-interruption-settlement.js';
import { readExperimentalStrictV2PricedSettlement } from '../../src/db/strict-v2-priced-settlement.js';
import { adaptExperimentalPersistedGenerationPricing } from '../../src/db/strict-v2-experimental-pricing-adapter.js';
import { admitExperimentalPricedStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-admission.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import {
  createGenerationPricingEvidence,
  validateGenerationPricingEvidence,
} from '../../src/engine/generation-pricing-evidence.js';
import { proposeGenerationPricing } from '../../src/engine/generation-pricing-proposal.js';
import {
  advanceTurn,
  completeTurn,
  createMachineState,
  turnKey,
} from '../../src/engine/state-machine.js';
import { estimateHistoricalStrictV2Pricing } from '../../src/engine/strict-v2-pricing.js';
import { strictSentenza } from '../../src/engine/strict-worker-sentenza.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import { verifyStrictV2PricedFinalSettlement } from '../../src/engine/strict-validator-v2-settlement.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type { StrictV2VerifiedGenerationPricing } from '../../src/types/strict-v2-replay-contract.js';
import { strictV2InitialFixture } from './strict-v2-accepted-fixture.js';
import { restoreStrictV2Protections } from './strict-v2-test-protections.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};
const context = (pricing: StrictV2VerifiedGenerationPricing) => ({
  ...pricing,
  dates: [],
  verifyDate: () => false,
});
const contract = {
  validateEvidence: (
    evidence: Readonly<Record<string, unknown>>,
    identity: { rootId: string; generation: number },
  ) => validateGenerationPricingEvidence(evidence, identity).ok,
  verify: (
    history: Parameters<typeof verifyStrictV2GenerationHistory>[0],
    binding: typeof compatibility,
    pricing: StrictV2VerifiedGenerationPricing,
  ) => verifyStrictV2GenerationHistory(history, binding, context(pricing)),
};
const validate = (
  input: Parameters<typeof verifyStrictV2PricedFinalSettlement>[0],
  binding: typeof compatibility,
  pricing: StrictV2VerifiedGenerationPricing,
) => verifyStrictV2PricedFinalSettlement(input, binding, context(pricing));

let db: Database.Database | undefined;
let directory: string | undefined;
afterEach(() => {
  vi.useRealTimers();
  if (db?.open) db.close();
  if (directory) rmSync(directory, { recursive: true, force: true });
  db = undefined;
  directory = undefined;
});

function fixture(
  options: {
    drain?: boolean;
    terminal?: boolean;
    dead?: boolean;
    charged?: boolean;
    open?: boolean;
  } = {},
) {
  directory = mkdtempSync(join(tmpdir(), 'priced-root-settlement-'));
  const createdFixture = strictV2InitialFixture(join(directory, 'history.sqlite'));
  db = createdFixture.db;
  const { input } = createdFixture;
  const created = createGenerationPricingEvidence(
    { rootId: 'root', generation: 1 },
    {
      provider: 'openai',
      model: 'gpt-6-astra',
      validFrom: '2026-11-15',
      validThrough: '2026-11-15',
      maxInputTokens: 1_000,
      maxOutputTokens: 100,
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
  input.snapshot.run.root.started_at = '2026-11-15T00:00:00.000Z';
  input.snapshot.run.provider.model = policy.model;
  input.snapshot.run.provider.maxTokens = policy.maxOutputTokens;
  const database = db;
  strictV2Write(database, () => createStrictV2InitialHistory(database, input));
  strictV2Write(database, () =>
    recordGenerationPricingEvidence(database, {
      rootId: 'root',
      generation: 1,
      evidence: created.value,
    }),
  );
  database.exec(
    'DROP TRIGGER strict_v2_journal_no_update; DROP TRIGGER strict_v2_operation_receipts_no_update',
  );
  const row = database
    .prepare("SELECT arguments_bytes FROM strict_v2_journal WHERE operation_id = 'launch'")
    .get() as { arguments_bytes: Buffer };
  const envelope = JSON.parse(row.arguments_bytes.toString()) as {
    arguments: Record<string, unknown>;
  };
  envelope.arguments.generationPricingSha256 = strictV2Encode(created.value).sha256;
  const encoded = strictV2Encode(envelope);
  database
    .prepare(
      "UPDATE strict_v2_journal SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = 'launch'",
    )
    .run(Buffer.from(encoded.json), encoded.sha256);
  database
    .prepare(
      "UPDATE strict_v2_operation_receipts SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = 'launch'",
    )
    .run(Buffer.from(encoded.json), encoded.sha256);
  restoreStrictV2Protections(database, [
    'strict_v2_journal_no_update',
    'strict_v2_operation_receipts_no_update',
  ]);
  const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
  let spendUsd = 0;
  if (options.terminal !== false || options.charged || options.open) {
    const writes = strictV2WorkerWrites({
      db: database,
      generation: 1,
      processIdentity: owner.processIdentity,
      handshakeNonceId: owner.handshakeId,
    });
    const machine = createMachineState(
      input.snapshot.run.procedure,
      input.snapshot.run.root.profile,
      [],
    );
    let revision = 1;
    if (options.charged) {
      const maximum = estimateHistoricalStrictV2Pricing(policy, {
        inputTokens: policy.maxInputTokens,
        outputTokens: policy.maxOutputTokens,
        date: '2026-11-15',
      });
      const observed = estimateHistoricalStrictV2Pricing(policy, {
        inputTokens: 10,
        outputTokens: 5,
        date: '2026-11-15',
      });
      if (!maximum.ok || !observed.ok) throw new Error('Missing pricing estimate');
      spendUsd = observed.value.costUsd;
      machine.status = 'running';
      const turn = advanceTurn(machine);
      if (!turn) throw new Error('Missing turn');
      const write = (expectedRevision: number) => ({
        lease: { rootId: 'root', epoch: 1 },
        childId: 'child',
        expectedRevision,
      });
      writes.openTurn(
        owner,
        write(1),
        save(machine, 1),
        openStrictTurn(turn, () => 1),
      );
      const dispatched = writes.dispatchActor(owner, write(2), 0, 'call', {
        version: 'strict-dispatch-bound-v2',
        bodySha256: 'a'.repeat(64),
        requestBytes: 100,
        costUpperBoundUsd: maximum.value.costUsd,
        pricingDate: '2026-11-15',
      });
      if (dispatched.kind !== 'created') throw new Error('Dispatch refused');
      writes.actorSucceeded(
        owner,
        write(3),
        0,
        'call',
        { content: 'answer', actType: 'written', isAiGenerated: true },
        {
          id: 'call',
          runId: 'child',
          provider: 'openai',
          model: policy.model,
          inputTokens: 10,
          outputTokens: 5,
          costUsd: spendUsd,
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
      if (advanceTurn(machine) !== null) throw new Error('Unexpected extra turn');
      revision = 5;
    } else if (options.open) {
      machine.status = 'running';
      const turn = advanceTurn(machine);
      if (!turn) throw new Error('Missing turn');
      writes.openTurn(
        owner,
        { lease: { rootId: 'root', epoch: 1 }, childId: 'child', expectedRevision: 1 },
        save(machine, 1),
        openStrictTurn(turn, () => 1),
      );
    } else {
      machine.status = 'stopped';
    }
    if (options.terminal !== false)
      writes.finishChild(
        owner,
        { lease: { rootId: 'root', epoch: 1 }, childId: 'child', expectedRevision: revision },
        save(machine, options.charged ? 1 : 0),
        {
          status: options.charged ? 'completed' : 'stopped',
          sentenza: strictSentenza(machine, 'child'),
        },
      );
  }
  if (options.drain !== false)
    publishStrictV2Drain(database, {
      rootId: 'root',
      generation: 1,
      workerPid: process.pid,
      processIdentity: owner.processIdentity,
      handshakeNonceId: owner.handshakeId,
      transportDrained: true,
    });
  let workerPid = process.pid;
  if (options.dead !== false) {
    const child = spawnSync(process.execPath, ['-e', '']);
    if (child.status !== 0 || !child.pid) throw new Error('Unable to create exited worker');
    workerPid = child.pid;
    database.exec(`DROP TRIGGER strict_v2_attempt_identity_immutable;
      DROP TRIGGER strict_v2_journal_no_update;
      DROP TRIGGER strict_v2_operation_receipts_no_update`);
    database.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(workerPid);
    database.prepare('UPDATE strict_v2_attempts SET worker_pid = ?').run(workerPid);
    const rows = database
      .prepare('SELECT operation_id, arguments_bytes FROM strict_v2_journal')
      .all() as {
      operation_id: string;
      arguments_bytes: Buffer;
    }[];
    for (const journal of rows) {
      const value = JSON.parse(journal.arguments_bytes.toString()) as Record<string, unknown>;
      value.workerPid = workerPid;
      const bytes = strictV2Encode(value);
      database
        .prepare(
          'UPDATE strict_v2_journal SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = ?',
        )
        .run(Buffer.from(bytes.json), bytes.sha256, journal.operation_id);
      database
        .prepare(
          'UPDATE strict_v2_operation_receipts SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = ?',
        )
        .run(Buffer.from(bytes.json), bytes.sha256, journal.operation_id);
    }
    restoreStrictV2Protections(database, [
      'strict_v2_attempt_identity_immutable',
      'strict_v2_journal_no_update',
      'strict_v2_operation_receipts_no_update',
    ]);
  }
  return {
    db: database,
    spendUsd,
    lease: {
      rootId: 'root',
      generation: 1,
      workerPid,
      processIdentity: owner.processIdentity,
      handshakeNonceId: owner.handshakeId,
    },
  };
}

function assertReserved(database: Database.Database) {
  expect(sumRunningCaps(database)).toBe(2);
  expect(
    database
      .prepare("SELECT status FROM runs WHERE id IN ('root', 'child') ORDER BY id")
      .pluck()
      .all(),
  ).toEqual(['running', 'running']);
  expect(database.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(
    0,
  );
}

describe('experimental priced root settlement', () => {
  it('settles a replay-verified charged call and preserves its recorded spend', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-15T12:00:00.000Z'));
    const data = fixture({ charged: true });
    expect(data.spendUsd).toBeGreaterThan(0);
    expect(
      data.db.prepare("SELECT cost_usd FROM cost_events WHERE id = 'call'").pluck().get(),
    ).toBe(data.spendUsd);
    const receipt = settleExperimentalStrictV2PricedRoot(
      data.db,
      data.lease,
      compatibility,
      contract,
      validate,
    );
    expect(receipt).toMatchObject({
      spendUsd: data.spendUsd,
      status: 'completed',
      children: [{ id: 'child', status: 'completed' }],
    });
    expect(sumRunningCaps(data.db)).toBe(0);
    expect(
      data.db
        .prepare("SELECT status FROM runs WHERE id IN ('root', 'child') ORDER BY id")
        .pluck()
        .all(),
    ).toEqual(['completed', 'completed']);
    expect(
      readExperimentalStrictV2PricedSettlement(data.db, 'root', compatibility, contract, validate),
    ).toEqual(receipt);
  });

  it.each([
    ['missing call cost', "DELETE FROM cost_events WHERE id = 'call'"],
    ['altered call cost', "UPDATE cost_events SET cost_usd = cost_usd + 0.01 WHERE id = 'call'"],
    ['missing transcript', "DELETE FROM transcripts WHERE id = 'strict:call'"],
  ])('retains the reservation for %s', (_reason, mutation) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-15T12:00:00.000Z'));
    const data = fixture({ charged: true });
    expect(data.db.prepare(mutation).run().changes).toBe(1);
    expect(() =>
      settleExperimentalStrictV2PricedRoot(data.db, data.lease, compatibility, contract, validate),
    ).toThrow();
    assertReserved(data.db);
  });

  it('atomically publishes a replay-verified priced receipt and terminal projections', () => {
    const data = fixture();
    const receipt = settleExperimentalStrictV2PricedRoot(
      data.db,
      data.lease,
      compatibility,
      contract,
      validate,
    );
    expect(receipt.status).toBe('stopped');
    expect(receipt.children).toEqual([{ id: 'child', status: 'stopped' }]);
    expect(sumRunningCaps(data.db)).toBe(0);
    expect(
      readExperimentalStrictV2PricedSettlement(data.db, 'root', compatibility, contract, validate),
    ).toEqual(receipt);
    expect(() =>
      settleExperimentalStrictV2PricedRoot(data.db, data.lease, compatibility, contract, validate),
    ).toThrow();
  });

  it.each([
    ['live worker', { dead: false }],
    ['missing drain', { drain: false }],
    ['nonterminal child', { terminal: false }],
  ])('retains the reservation for %s', (_reason, options) => {
    const data = fixture(options);
    expect(() =>
      settleExperimentalStrictV2PricedRoot(data.db, data.lease, compatibility, contract, validate),
    ).toThrow();
    assertReserved(data.db);
  });

  it('retains the reservation when another execution claim is held', () => {
    const data = fixture();
    const claim = claimStrictV2Execution(data.db, 'root');
    try {
      expect(() =>
        settleExperimentalStrictV2PricedRoot(
          data.db,
          data.lease,
          compatibility,
          contract,
          validate,
        ),
      ).toThrow();
      assertReserved(data.db);
    } finally {
      claim.release();
    }
  });

  it('rolls back receipt and child projections when root publication fails', () => {
    const data = fixture();
    data.db.exec(`CREATE TRIGGER test_root_failure BEFORE UPDATE OF status ON runs
      WHEN OLD.id = 'root' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    expect(() =>
      settleExperimentalStrictV2PricedRoot(data.db, data.lease, compatibility, contract, validate),
    ).toThrow(/injected failure/);
    assertReserved(data.db);
  });

  it('rolls back validator and replay writes', () => {
    const data = fixture();
    const heartbeat = data.db
      .prepare("SELECT heartbeat_at FROM runs WHERE id = 'root'")
      .pluck()
      .get();
    const writing = {
      ...contract,
      verify: (...args: Parameters<typeof contract.verify>) => {
        const state = contract.verify(...args);
        data.db.prepare("UPDATE runs SET heartbeat_at = 'changed' WHERE id = 'root'").run();
        return state;
      },
    };
    expect(() =>
      settleExperimentalStrictV2PricedRoot(data.db, data.lease, compatibility, writing, validate),
    ).toThrow();
    expect(() =>
      settleExperimentalStrictV2PricedRoot(
        data.db,
        data.lease,
        compatibility,
        contract,
        (input) => {
          data.db.prepare("UPDATE runs SET heartbeat_at = 'changed' WHERE id = 'root'").run();
          return input.receipt;
        },
      ),
    ).toThrow();
    expect(data.db.prepare("SELECT heartbeat_at FROM runs WHERE id = 'root'").pluck().get()).toBe(
      heartbeat,
    );
    assertReserved(data.db);
  });

  it('rejects mismatched leases and pricing contracts without releasing the cap', () => {
    const data = fixture();
    expect(() =>
      settleExperimentalStrictV2PricedRoot(
        data.db,
        { ...data.lease, handshakeNonceId: 'wrong' },
        compatibility,
        contract,
        validate,
      ),
    ).toThrow();
    expect(() =>
      settleExperimentalStrictV2PricedRoot(
        data.db,
        data.lease,
        compatibility,
        { ...contract, validateEvidence: () => false },
        validate,
      ),
    ).toThrow();
    assertReserved(data.db);
  });
});

describe('experimental priced clean interruption', () => {
  const settle = (data: ReturnType<typeof fixture>, binding = data.lease, pricing = contract) =>
    settleExperimentalStrictV2PricedInterruption(
      data.db,
      binding,
      compatibility,
      pricing,
      'direct',
    );

  it.each([false, true])('selects the verified terminal outcome=%s atomically', (terminal) => {
    const data = fixture({ terminal });
    const result = settleExperimentalStrictV2PricedOutcome(
      data.db,
      data.lease,
      compatibility,
      contract,
      validate,
    );
    expect(result).toEqual({ status: terminal ? 'stopped' : 'errored', spendUsd: 0 });
    expect(sumRunningCaps(data.db)).toBe(0);
    expect(data.db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(
      terminal ? 1 : 0,
    );
    expect(
      data.db
        .prepare("SELECT count(*) FROM strict_v2_journal WHERE operation_type = 'error'")
        .pluck()
        .get(),
    ).toBe(terminal ? 0 : 1);
  });

  it('never falls back to interruption when terminal receipt validation fails', () => {
    const data = fixture();
    expect(() =>
      settleExperimentalStrictV2PricedOutcome(data.db, data.lease, compatibility, contract, () => {
        throw new Error('invalid terminal receipt');
      }),
    ).toThrow('invalid terminal receipt');
    assertReserved(data.db);
    expect(
      data.db
        .prepare("SELECT count(*) FROM strict_v2_journal WHERE operation_type = 'error'")
        .pluck()
        .get(),
    ).toBe(0);
  });

  it.each([false, true])('journals a clean interruption with charged=%s', (charged) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-15T12:00:00.000Z'));
    const data = fixture({ terminal: false, charged });
    const revision = data.db.prepare('SELECT root_revision FROM strict_v2_roots').pluck().get();
    expect(settle(data)).toEqual({ status: 'errored', spendUsd: data.spendUsd });
    expect(sumRunningCaps(data.db)).toBe(0);
    expect(data.db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe(
      'errored',
    );
    expect(data.db.prepare("SELECT status FROM runs WHERE id = 'child'").pluck().get()).toBe(
      'running',
    );
    expect(data.db.prepare('SELECT root_revision FROM strict_v2_roots').pluck().get()).toBe(
      Number(revision) + 1,
    );
    const journal = data.db
      .prepare(
        "SELECT operation_id, arguments_bytes, arguments_sha256 FROM strict_v2_journal WHERE operation_type = 'error'",
      )
      .get() as {
      operation_id: string;
      arguments_bytes: Buffer;
      arguments_sha256: string;
    };
    const receipt = data.db
      .prepare(
        "SELECT arguments_bytes, arguments_sha256, result_bytes, result_sha256 FROM strict_v2_operation_receipts WHERE operation_id = ? AND kind = 'error'",
      )
      .get(journal.operation_id);
    expect(receipt).toMatchObject({
      arguments_bytes: journal.arguments_bytes,
      arguments_sha256: journal.arguments_sha256,
      result_bytes: Buffer.from('null'),
      result_sha256: strictV2Encode(null).sha256,
    });
    expect(data.db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(
      0,
    );
    const replay = adaptExperimentalPersistedGenerationPricing(
      data.db,
      'root',
      compatibility,
      contract,
    );
    expect(replay.state.status).toBe('errored');
    expect(replay.history.root.spendUsd).toBe(data.spendUsd);
    expect(replay.state.children.get('child')?.terminal).toBeNull();
    expect(() => settle(data)).toThrow();
  });

  it('reserves the full cap when admitting a subsequent priced generation', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-15T12:00:00.000Z'));
    const data = fixture({ terminal: false, charged: true });
    expect(settle(data).spendUsd).toBeGreaterThan(0);
    const generations = {
      replay: replayStrictV2Generations,
      verify: verifyStrictV2GenerationHistory,
    };
    const pricing = {
      ...contract,
      validate: (
        history: Parameters<typeof validateStrictV2GenerationPolicy>[0],
        binding: typeof compatibility,
        mode: { mode: 'preview' },
        records: StrictV2VerifiedGenerationPricing,
      ) => validateStrictV2GenerationPolicy(history, binding, mode, context(records)),
    };
    const replay = adaptExperimentalPersistedGenerationPricing(
      data.db,
      'root',
      compatibility,
      contract,
    );
    const approval = (requestId: string) => {
      const preview = previewStrictV2(
        data.db,
        'root',
        compatibility,
        validateStrictV2History,
        readStrictV2AdmissionBudget,
        generations,
        validateStrictV2GenerationPolicy,
        pricing,
      );
      expect(preview.replayValid).toBe(true);
      const proposal = proposeGenerationPricing(
        replay.state.snapshot.run,
        'root',
        2,
        preview.previewToken,
        '2026-11-15',
      );
      if (!proposal.ok) throw new Error(proposal.reason);
      return {
        version: 2 as const,
        rootId: 'root',
        requestId,
        previewToken: proposal.previewToken,
        approvedCapUsd: 2,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
    };
    const inputs = {
      compatibility,
      validate: validateStrictV2History,
      generations,
      validateGenerations: validateStrictV2GenerationPolicy,
    };
    const proposedPricing = {
      pricing,
      propose: (
        snapshot: Parameters<typeof proposeGenerationPricing>[0],
        rootId: string,
        generation: number,
        token: string,
      ) => proposeGenerationPricing(snapshot, rootId, generation, token, '2026-11-15'),
    };
    setAppState(data.db, 'config.global_budget_usd', '1.999');
    expect(
      admitExperimentalPricedStrictV2Prespawn(
        data.db,
        approval('after-interruption'),
        inputs,
        proposedPricing,
        readStrictV2AdmissionBudget,
      ).receipt,
    ).toMatchObject({ decision: 'rejected', code: 'budget_exceeded' });
    expect(sumRunningCaps(data.db)).toBe(0);
    setAppState(data.db, 'config.global_budget_usd', '2');
    expect(
      admitExperimentalPricedStrictV2Prespawn(
        data.db,
        approval('after-interruption-approved'),
        inputs,
        proposedPricing,
        readStrictV2AdmissionBudget,
      ).receipt,
    ).toMatchObject({ decision: 'accepted', generation: 2 });
    expect(sumRunningCaps(data.db)).toBe(2);
  });

  it.each([
    ['live PID', { terminal: false, dead: false }],
    ['undrained attempt', { terminal: false, drain: false }],
    ['open turn', { terminal: false, open: true }],
    ['terminal history', {}],
  ])('retains the reservation for %s', (_label, options) => {
    const data = fixture(options);
    expect(() => settle(data)).toThrow();
    assertReserved(data.db);
    expect(
      data.db
        .prepare("SELECT count(*) FROM strict_v2_journal WHERE operation_type = 'error'")
        .pluck()
        .get(),
    ).toBe(0);
  });

  it('rejects mismatched leases, invalid pricing, and competing claims', () => {
    const data = fixture({ terminal: false });
    for (const binding of [
      { ...data.lease, generation: 2 },
      { ...data.lease, workerPid: data.lease.workerPid + 1 },
      { ...data.lease, processIdentity: 'wrong' },
      { ...data.lease, handshakeNonceId: 'wrong' },
    ])
      expect(() => settle(data, binding)).toThrow();
    expect(() =>
      settle(data, data.lease, { ...contract, validateEvidence: () => false }),
    ).toThrow();
    const claim = claimStrictV2Execution(data.db, 'root');
    try {
      expect(() => settle(data)).toThrow();
    } finally {
      claim.release();
    }
    assertReserved(data.db);
  });

  it('rolls back interruption evidence and replay writes on failure', () => {
    const data = fixture({ terminal: false });
    const revision = data.db.prepare('SELECT root_revision FROM strict_v2_roots').pluck().get();
    const writing = {
      ...contract,
      verify: (...args: Parameters<typeof contract.verify>) => {
        const state = contract.verify(...args);
        data.db.prepare("UPDATE runs SET heartbeat_at = 'changed' WHERE id = 'root'").run();
        return state;
      },
    };
    const heartbeat = data.db
      .prepare("SELECT heartbeat_at FROM runs WHERE id = 'root'")
      .pluck()
      .get();
    expect(() => settle(data, data.lease, writing)).toThrow();
    expect(data.db.prepare("SELECT heartbeat_at FROM runs WHERE id = 'root'").pluck().get()).toBe(
      heartbeat,
    );
    data.db.exec(`CREATE TRIGGER test_root_failure BEFORE UPDATE OF status ON runs
      WHEN OLD.id = 'root' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    expect(() => settle(data)).toThrow(/injected failure/);
    expect(data.db.prepare('SELECT root_revision FROM strict_v2_roots').pluck().get()).toBe(
      revision,
    );
    expect(
      data.db
        .prepare("SELECT count(*) FROM strict_v2_journal WHERE operation_type = 'error'")
        .pluck()
        .get(),
    ).toBe(0);
    expect(
      data.db
        .prepare("SELECT count(*) FROM strict_v2_operation_receipts WHERE kind = 'error'")
        .pluck()
        .get(),
    ).toBe(0);
    assertReserved(data.db);
  });

  it('rejects altered charged evidence', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-15T12:00:00.000Z'));
    const data = fixture({ terminal: false, charged: true });
    data.db.prepare("UPDATE cost_events SET cost_usd = cost_usd + 0.01 WHERE id = 'call'").run();
    expect(() => settle(data)).toThrow();
    assertReserved(data.db);
  });

  it('rejects an extraneous legacy child projection', () => {
    const data = fixture({ terminal: false });
    data.db
      .prepare(
        "INSERT INTO runs (id, case_id, parent_run_id, status, cost_cap_usd) VALUES ('extra', 'case', 'root', 'running', 2)",
      )
      .run();
    expect(() => settle(data)).toThrow();
    assertReserved(data.db);
  });
});
