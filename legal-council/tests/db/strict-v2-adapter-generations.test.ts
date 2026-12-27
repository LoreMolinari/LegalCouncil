import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { adaptVerifiedStrictV2History } from '../../src/db/strict-v2-adapter-validated.js';
import { decideStrictV2Admission } from '../../src/db/strict-v2-admission.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import {
  adaptVerifiedStrictV2GenerationHistory,
  replayExperimentalPersistedStrictV2Generations,
} from '../../src/services/strict-v2-experimental.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { appendStrictV2Event } from '../../src/db/strict-v2-journal.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { createStrictV2Store, createStrictV2WorkerStore } from '../../src/db/strict-v2-store.js';
import { advanceTurn, completeTurn, turnKey } from '../../src/engine/state-machine.js';
import { save, toMachine } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { strictV2Decode } from '../../src/types/strict-v2-canonical.js';
import type { ChildCheckpoint } from '../../src/types/run-store.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import { restoreStrictV2Protections } from './strict-v2-test-protections.js';
import {
  initialStrictV2Replay,
  validateStrictV2ActiveHistory,
  validateStrictV2History,
} from '../../src/engine/strict-validator-v2.js';
import { replayStrictV2Event } from '../../src/engine/strict-validator-v2-replay.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

function appendGeneration(
  db: Database.Database,
  generation: number,
  active = false,
  cap = 2,
): void {
  const requestId = `request-${generation}`;
  const previewToken = `preview-${generation}`;
  const approval = {
    version: 2,
    rootId: 'root',
    requestId,
    previewToken,
    approvedCapUsd: cap,
    confirmCost: true,
    acknowledgeUncertainCharges: true,
  };
  const receipt = {
    approval,
    decision: 'accepted',
    code: 'accepted',
    generation,
    decidedAt: 'later',
  };
  const approvalBytes = strictV2Encode(approval);
  const receiptBytes = strictV2Encode(receipt);
  strictV2Write(db, () => {
    db.prepare(`INSERT INTO strict_v2_attempts VALUES (?, ?, ?, ?, ?, 'active', ?, NULL)`).run(
      'root',
      generation,
      process.pid,
      `owner-${generation}`,
      `nonce-${generation}`,
      'later',
    );
    db.prepare(`INSERT INTO strict_v2_resume_decisions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      'root',
      requestId,
      Buffer.from(approvalBytes.json),
      approvalBytes.sha256,
      'accepted',
      'accepted',
      Buffer.from(receiptBytes.json),
      receiptBytes.sha256,
      generation,
      'later',
    );
    db.prepare('UPDATE strict_v2_roots SET active_generation = ? WHERE root_id = ?').run(
      generation,
      'root',
    );
    const base = {
      rootId: 'root',
      generation,
      workerPid: process.pid,
      processIdentity: `owner-${generation}`,
      handshakeNonceId: `nonce-${generation}`,
      createdAt: 'later',
    };
    appendStrictV2Event(
      db,
      {
        ...base,
        operationId: `resume-${generation}`,
        kind: 'resume',
        arguments: { requestId, previewToken, approvedCapUsd: cap },
      },
      null,
    );
    if (active) {
      db.prepare("UPDATE runs SET status = 'running' WHERE id = 'root'").run();
      return;
    }
    appendStrictV2Event(
      db,
      {
        ...base,
        operationId: `drain-${generation}`,
        kind: 'drain',
        arguments: { state: 'drained' },
      },
      null,
    );
    appendStrictV2Event(
      db,
      { ...base, operationId: `error-${generation}`, kind: 'error', arguments: {} },
      null,
    );
    db.prepare(
      `UPDATE strict_v2_attempts SET state = 'draining' WHERE root_id = 'root' AND generation = ?`,
    ).run(generation);
    db.prepare(
      `UPDATE strict_v2_attempts SET state = 'drained', ended_at = 'later' WHERE root_id = 'root' AND generation = ?`,
    ).run(generation);
  });
}

function fixture(path = ':memory:'): Database.Database {
  const { db, input } = strictV2InitialFixture(path);
  publishAcceptedActorHistory(db, input);
  appendGeneration(db, 2);
  appendGeneration(db, 3);
  return db;
}

function rewriteEnvelope(
  db: Database.Database,
  operationId: string,
  change: (value: Record<string, unknown>) => void,
): void {
  const row = db
    .prepare('SELECT arguments_bytes FROM strict_v2_journal WHERE operation_id = ?')
    .get(operationId) as { arguments_bytes: Buffer };
  const envelope = JSON.parse(row.arguments_bytes.toString()) as Record<string, unknown>;
  change(envelope);
  const bytes = strictV2Encode(envelope);
  db.exec(
    'DROP TRIGGER strict_v2_journal_no_update; DROP TRIGGER strict_v2_operation_receipts_no_update',
  );
  db.prepare(
    'UPDATE strict_v2_journal SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = ?',
  ).run(Buffer.from(bytes.json), bytes.sha256, operationId);
  db.prepare(
    'UPDATE strict_v2_operation_receipts SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = ?',
  ).run(Buffer.from(bytes.json), bytes.sha256, operationId);
}

function rewriteDispatch(
  db: Database.Database,
  callId: string,
  field: 'receipt' | 'turnOrdinal',
): void {
  const row = db
    .prepare(
      "SELECT operation_id FROM strict_v2_call_receipts WHERE call_id = ? AND phase = 'dispatch'",
    )
    .get(callId) as { operation_id: string };
  const value = field === 'receipt' ? { unexpected: true } : 999;
  rewriteEnvelope(db, row.operation_id, (envelope) => {
    (envelope.arguments as Record<string, unknown>)[field] = value;
  });
  db.exec('DROP TRIGGER strict_v2_call_receipts_no_update');
  if (field === 'receipt') {
    const bytes = strictV2Encode(value);
    db.prepare(
      "UPDATE strict_v2_call_receipts SET receipt_bytes = ?, receipt_sha256 = ? WHERE call_id = ? AND phase = 'dispatch'",
    ).run(Buffer.from(bytes.json), bytes.sha256, callId);
  } else {
    db.prepare(
      "UPDATE strict_v2_call_receipts SET turn_ordinal = ? WHERE call_id = ? AND phase = 'dispatch'",
    ).run(value, callId);
  }
  restoreStrictV2Protections(db, [
    'strict_v2_journal_no_update',
    'strict_v2_operation_receipts_no_update',
    'strict_v2_call_receipts_no_update',
  ]);
}

describe('experimental persisted generation mapping', () => {
  it('does not treat a surviving run without a strict root as absent', () => {
    const { db } = strictV2InitialFixture();
    try {
      const store = createStrictV2Store(db, binding, validateStrictV2History);
      expect(store.load('missing')).toBeNull();
      expect(() => store.load('root')).toThrow(/incomplete/i);
    } finally {
      db.close();
    }
  });

  it.each([
    ['receipt', false],
    ['receipt', true],
    ['turnOrdinal', false],
    ['turnOrdinal', true],
  ] as const)(
    'rejects altered prior dispatch %s on generation reads and in-flight settlement (in-flight: %s)',
    (field, inFlight) => {
      const { db, input } = strictV2InitialFixture();
      input.snapshot.run.procedure.phases[0].turns.push({
        actor: 'a',
        act: 'second',
        when: 'true',
      });
      try {
        publishAcceptedActorHistory(db, input);
        appendGeneration(db, 2, true);
        const owner = { pid: process.pid, processIdentity: 'owner-2', handshakeId: 'nonce-2' };
        const replay = {
          initial: initialStrictV2Replay,
          replay: replayStrictV2Event,
          validate: validateStrictV2ActiveHistory,
          validateGenerations: validateStrictV2GenerationPolicy,
          generations: {
            replay: replayStrictV2Generations,
            verify: verifyStrictV2GenerationHistory,
          },
        };
        const { store } = createStrictV2WorkerStore(
          {
            db,
            generation: 2,
            processIdentity: owner.processIdentity,
            handshakeNonceId: owner.handshakeId,
          },
          binding,
          owner,
          replay,
        );
        const write = (expectedRevision: number) => ({
          lease: { rootId: 'root', epoch: 2 },
          childId: 'child',
          expectedRevision,
        });
        if (inFlight) {
          const loaded = store.load('root');
          const machine = toMachine(input.snapshot.run, loaded!.children[0]);
          const turn = advanceTurn(machine);
          if (!turn) throw new Error('Missing second turn');
          store.openTurn(
            write(5),
            save(machine, 2),
            openStrictTurn(turn, () => 2),
          );
          store.dispatchActor(write(6), 0, 'call-2');
        }
        rewriteDispatch(db, 'call', field);
        const error = field === 'receipt' ? /dispatch receipt/ : /dispatch identity/;
        if (inFlight) {
          expect(() => store.actorFailed(write(7), 0, 'call-2', 'error', null)).toThrow(error);
          expect(
            db
              .prepare(
                "SELECT count(*) FROM strict_v2_call_receipts WHERE call_id = 'call-2' AND phase != 'dispatch'",
              )
              .pluck()
              .get(),
          ).toBe(0);
        } else {
          expect(() => store.load('root')).toThrow(error);
          expect(() => store.readTranscript('child')).toThrow(error);
          expect(() => store.readCostEvents('child')).toThrow(error);
        }
      } finally {
        db.close();
      }
    },
  );

  it.each(['receipt', 'turnOrdinal'] as const)(
    'rejects rehashed prior-generation dispatch %s in both standalone adapters',
    (field) => {
      const db = fixture();
      try {
        expect(adaptVerifiedStrictV2GenerationHistory(db, 'root', binding).admissionAllowed).toBe(
          false,
        );
        expect(replayExperimentalPersistedStrictV2Generations(db, 'root').admissionAllowed).toBe(
          false,
        );
        rewriteDispatch(db, 'call', field);
        const error = field === 'receipt' ? /dispatch receipt/ : /dispatch identity/;
        expect(() => adaptVerifiedStrictV2GenerationHistory(db, 'root', binding)).toThrow(error);
        expect(() => replayExperimentalPersistedStrictV2Generations(db, 'root')).toThrow(error);
      } finally {
        db.close();
      }
    },
  );

  it('rejects a rehashed settlement with a mismatched turn in both standalone adapters', () => {
    const db = fixture();
    try {
      const row = db
        .prepare(
          "SELECT operation_id FROM strict_v2_call_receipts WHERE call_id = 'call' AND phase = 'success'",
        )
        .get() as { operation_id: string };
      rewriteEnvelope(db, row.operation_id, (envelope) => {
        (envelope.arguments as Record<string, unknown>).turnOrdinal = 999;
      });
      db.exec('DROP TRIGGER strict_v2_call_receipts_no_update');
      db.prepare(
        "UPDATE strict_v2_call_receipts SET turn_ordinal = 999 WHERE call_id = 'call' AND phase = 'success'",
      ).run();
      expect(() => adaptVerifiedStrictV2GenerationHistory(db, 'root', binding)).toThrow(
        /dispatch identity/,
      );
      expect(() => replayExperimentalPersistedStrictV2Generations(db, 'root')).toThrow(
        /dispatch identity/,
      );
    } finally {
      db.close();
    }
  });

  it('rejects settlement before dispatch in both standalone adapters', () => {
    const db = fixture();
    try {
      db.exec('DROP TRIGGER strict_v2_journal_no_update');
      db.prepare(
        "UPDATE strict_v2_journal SET root_revision = 100 WHERE operation_type = 'call_dispatch'",
      ).run();
      db.prepare(
        "UPDATE strict_v2_journal SET root_revision = root_revision - 1 WHERE operation_type = 'call_success'",
      ).run();
      db.prepare('UPDATE strict_v2_journal SET root_revision = 4 WHERE root_revision = 100').run();
      expect(() => adaptVerifiedStrictV2GenerationHistory(db, 'root', binding)).toThrow();
      expect(() => replayExperimentalPersistedStrictV2Generations(db, 'root')).toThrow();
    } finally {
      db.close();
    }
  });

  it('continues a verified second generation through the fenced worker store', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-v2-store-generations-'));
    const path = join(directory, 'history.db');
    const { db, input } = strictV2InitialFixture(path);
    input.snapshot.run.procedure.phases[0].turns.push({
      actor: 'a',
      act: 'second',
      when: 'true',
    });
    try {
      publishAcceptedActorHistory(db, input);
      appendGeneration(db, 2, true);
      const owner = { pid: process.pid, processIdentity: 'owner-2', handshakeId: 'nonce-2' };
      const replay = {
        initial: initialStrictV2Replay,
        replay: replayStrictV2Event,
        validate: validateStrictV2ActiveHistory,
        validateGenerations: validateStrictV2GenerationPolicy,
        generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
      };
      const { store } = createStrictV2WorkerStore(
        {
          db,
          generation: 2,
          processIdentity: owner.processIdentity,
          handshakeNonceId: owner.handshakeId,
        },
        binding,
        owner,
        replay,
      );
      const loaded = store.load('root');
      expect(loaded?.recordedSpendUsd).toBe(0.000001);
      expect(store.readTranscript('child').map((entry) => entry.content)).toEqual(['answer']);
      const withoutGenerations = createStrictV2WorkerStore(
        {
          db,
          generation: 2,
          processIdentity: owner.processIdentity,
          handshakeNonceId: owner.handshakeId,
        },
        binding,
        owner,
        {
          initial: initialStrictV2Replay,
          replay: replayStrictV2Event,
          validate: validateStrictV2ActiveHistory,
        },
      ).store;
      expect(() => withoutGenerations.load('root')).toThrow(/unsupported/i);
      const wrongBinding = createStrictV2WorkerStore(
        {
          db,
          generation: 2,
          processIdentity: owner.processIdentity,
          handshakeNonceId: owner.handshakeId,
        },
        { ...binding, credentialScope: 'wrong' },
        owner,
        replay,
      ).store;
      expect(() => wrongBinding.load('root')).toThrow();
      const stale = createStrictV2WorkerStore(
        { db, generation: 1, processIdentity: 'test-process', handshakeNonceId: 'nonce' },
        binding,
        { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' },
        replay,
      );
      expect(() =>
        stale.writes.verifyLease(
          { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' },
          { rootId: 'root', epoch: 1 },
        ),
      ).toThrow();
      const machine = toMachine(input.snapshot.run, loaded!.children[0]);
      const turn = advanceTurn(machine);
      if (!turn) throw new Error('Missing second turn');
      const write = (expectedRevision: number) => ({
        lease: { rootId: 'root', epoch: 2 },
        childId: 'child',
        expectedRevision,
      });
      store.openTurn(
        write(5),
        save(machine, 2),
        openStrictTurn(turn, () => 2),
      );
      store.dispatchActor(write(6), 0, 'call-2');
      expect(() => store.load('root')).toThrow();
      expect(() => withoutGenerations.actorFailed(write(7), 0, 'call-2', 'error', null)).toThrow(
        /unsupported/i,
      );
      expect(() => wrongBinding.actorFailed(write(7), 0, 'call-2', 'error', null)).toThrow();
      db.prepare(
        "UPDATE strict_v2_checkpoints SET checkpoint_sha256 = ? WHERE child_id = 'child'",
      ).run('0'.repeat(64));
      expect(() => store.actorFailed(write(7), 0, 'call-2', 'error', null)).toThrow();
      const checkpointDigest = db
        .prepare(
          "SELECT checkpoint_sha256 FROM strict_v2_journal WHERE operation_type = 'call_dispatch' AND generation = 2",
        )
        .pluck()
        .get();
      db.prepare(
        "UPDATE strict_v2_checkpoints SET checkpoint_sha256 = ? WHERE child_id = 'child'",
      ).run(checkpointDigest);
      expect(
        db
          .prepare(
            "SELECT count(*) FROM strict_v2_call_receipts WHERE call_id = 'call-2' AND phase != 'dispatch'",
          )
          .pluck()
          .get(),
      ).toBe(0);
      store.actorSucceeded(
        write(7),
        0,
        'call-2',
        { content: 'second answer', actType: 'written', isAiGenerated: true },
        {
          id: 'call-2',
          runId: 'child',
          provider: 'openai',
          model: 'm',
          costUsd: 0.000003,
          inputTokens: 2,
          outputTokens: 1,
        },
        true,
      );
      expect(store.load('root')?.recordedSpendUsd).toBe(0.000004);
      expect(store.readTranscript('child').map((entry) => entry.content)).toEqual([
        'answer',
        'second answer',
      ]);
      expect(store.readCostEvents('child')).toHaveLength(2);
      db.close();
      const reopened = new Database(path);
      try {
        const reader = createStrictV2WorkerStore(
          {
            db: reopened,
            generation: 2,
            processIdentity: owner.processIdentity,
            handshakeNonceId: owner.handshakeId,
          },
          binding,
          owner,
          replay,
        ).store;
        expect(reader.load('root')?.recordedSpendUsd).toBe(0.000004);
        reopened
          .prepare("UPDATE transcripts SET content = 'tampered' WHERE id = 'strict:call-2'")
          .run();
        expect(() => reader.load('root')).toThrow();
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it.each([
    ['below', 0.000002, true],
    ['at', 0.000001, false],
    ['above', 0.0000005, false],
  ])(
    'requires remaining lifetime budget for a persisted resume with spend %s cap',
    (_label, cap, allowed) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-v2-resume-cap-'));
      const path = join(directory, 'history.db');
      const { db, input } = strictV2InitialFixture(path);
      try {
        input.snapshot.run.root.cost_cap_usd = cap;
        input.snapshot.run.children[0].cost_cap_usd = cap;
        db.prepare("UPDATE runs SET cost_cap_usd = ? WHERE id IN ('root', 'child')").run(cap);
        publishAcceptedActorHistory(db, input);
        const preview = previewStrictV2(
          db,
          'root',
          binding,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
        );
        expect(preview).toMatchObject({
          replayValid: true,
          eligible: false,
          admissionAllowed: false,
          recordedSpendUsd: 0.000001,
          remainingUsd: Math.max(0, cap - 0.000001),
        });
        expect(
          decideStrictV2Admission(db, {
            version: 2,
            rootId: 'root',
            requestId: 'refused',
            previewToken: preview.previewToken,
            approvedCapUsd: cap,
            confirmCost: true,
            acknowledgeUncertainCharges: true,
          }).receipt,
        ).toMatchObject({ decision: 'rejected', code: 'admission_unavailable', generation: null });
        appendGeneration(db, 2, false, cap);
        db.close();
        const reopened = new Database(path);
        try {
          if (allowed) {
            expect(adaptVerifiedStrictV2GenerationHistory(reopened, 'root', binding)).toMatchObject(
              {
                admissionAllowed: false,
              },
            );
            expect(replayExperimentalPersistedStrictV2Generations(reopened, 'root')).toMatchObject({
              admissionAllowed: false,
            });
          } else {
            expect(() =>
              adaptVerifiedStrictV2GenerationHistory(reopened, 'root', binding),
            ).toThrow();
            expect(() =>
              replayExperimentalPersistedStrictV2Generations(reopened, 'root'),
            ).toThrow();
          }
        } finally {
          reopened.close();
        }
      } finally {
        if (db.open) db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it('replays two persisted resumes after reopen without enabling verified admission', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-v2-persisted-generations-'));
    const path = join(directory, 'history.db');
    const db = fixture(path);
    try {
      db.close();
      const reopened = new Database(path);
      try {
        const result = replayExperimentalPersistedStrictV2Generations(reopened, 'root');
        expect(result.admissionAllowed).toBe(false);
        expect(result.state.attempts.map((attempt) => attempt.generation)).toEqual([1, 2, 3]);
        expect(result.state.calls).toHaveLength(1);
        expect(result.state.costs).toHaveLength(1);
        const verified = adaptVerifiedStrictV2GenerationHistory(reopened, 'root', binding);
        expect(verified.admissionAllowed).toBe(false);
        expect(verified.state.attempts).toEqual(result.state.attempts);
        expect(() =>
          adaptVerifiedStrictV2GenerationHistory(reopened, 'root', {
            ...binding,
            credentialScope: 'other',
          }),
        ).toThrow();
        expect(() => adaptVerifiedStrictV2History(reopened, 'root')).toThrow();
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('replays a real worker settlement in the next persisted generation after reopen', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-v2-worker-generations-'));
    const path = join(directory, 'history.db');
    const { db, input } = strictV2InitialFixture(path);
    input.snapshot.run.procedure.phases[0].turns.push({
      actor: 'a',
      act: 'second',
      when: 'true',
    });
    try {
      publishAcceptedActorHistory(db, input);
      appendGeneration(db, 2, true);
      const row = db
        .prepare('SELECT checkpoint_bytes, checkpoint_sha256 FROM strict_v2_checkpoints')
        .get() as { checkpoint_bytes: Buffer; checkpoint_sha256: string };
      const checkpoint = strictV2Decode({
        json: row.checkpoint_bytes.toString(),
        sha256: row.checkpoint_sha256,
      }) as ChildCheckpoint;
      const machine = toMachine(input.snapshot.run, checkpoint);
      const turn = advanceTurn(machine);
      if (!turn) throw new Error('Missing second turn');
      const writes = strictV2WorkerWrites({
        db,
        generation: 2,
        processIdentity: 'owner-2',
        handshakeNonceId: 'nonce-2',
      });
      const owner = { pid: process.pid, processIdentity: 'owner-2', handshakeId: 'nonce-2' };
      const write = (expectedRevision: number) => ({
        lease: { rootId: 'root', epoch: 2 },
        childId: 'child',
        expectedRevision,
      });
      writes.openTurn(
        owner,
        write(5),
        save(machine, 2),
        openStrictTurn(turn, () => 2),
      );
      writes.dispatchActor(owner, write(6), 0, 'call-2');
      writes.actorSucceeded(
        owner,
        write(7),
        0,
        'call-2',
        { content: 'second answer', actType: 'written', isAiGenerated: true },
        {
          id: 'call-2',
          runId: 'child',
          provider: 'openai',
          model: 'm',
          costUsd: 0.000003,
          inputTokens: 2,
          outputTokens: 1,
        },
        true,
      );
      completeTurn(
        machine,
        turn.phase.id,
        turnKey(turn.turn.act, turn.roundIndex ?? undefined),
        'second answer',
      );
      writes.checkpointTurn(owner, write(8), save(machine, 2));
      db.close();
      const reopened = new Database(path);
      try {
        const result = adaptVerifiedStrictV2GenerationHistory(reopened, 'root', binding);
        expect(result.admissionAllowed).toBe(false);
        expect(result.state.calls.map(({ generation }) => generation)).toEqual([1, 2]);
        expect(result.state.costs).toHaveLength(2);
        expect(result.state.transcripts).toHaveLength(2);
        reopened
          .prepare("UPDATE transcripts SET content = 'tampered' WHERE id = 'strict:call-2'")
          .run();
        expect(() => adaptVerifiedStrictV2GenerationHistory(reopened, 'root', binding)).toThrow();
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    [
      'wrong preview',
      (envelope: Record<string, unknown>) => {
        (envelope.arguments as Record<string, unknown>).previewToken = 'other';
      },
    ],
    [
      'wrong cap',
      (envelope: Record<string, unknown>) => {
        (envelope.arguments as Record<string, unknown>).approvedCapUsd = 3;
      },
    ],
    [
      'worker identity',
      (envelope: Record<string, unknown>) => {
        envelope.processIdentity = 'other';
      },
    ],
    [
      'nonce',
      (envelope: Record<string, unknown>) => {
        envelope.handshakeNonceId = 'other';
      },
    ],
    [
      'extra argument',
      (envelope: Record<string, unknown>) => {
        (envelope.arguments as Record<string, unknown>).extra = true;
      },
    ],
  ])('rejects rehashed %s', (_label, change) => {
    const db = fixture();
    try {
      rewriteEnvelope(db, 'resume-2', change);
      expect(() => adaptVerifiedStrictV2GenerationHistory(db, 'root', binding)).toThrow();
    } finally {
      db.close();
    }
  });

  it('rejects a missing or altered accepted decision', () => {
    const db = fixture();
    try {
      db.exec(
        'DROP TRIGGER strict_v2_resume_decisions_no_delete; DELETE FROM strict_v2_resume_decisions WHERE generation = 2',
      );
      expect(() => adaptVerifiedStrictV2GenerationHistory(db, 'root', binding)).toThrow();
    } finally {
      db.close();
    }
  });

  it('rejects a persisted decision with an invalid digest', () => {
    const db = fixture();
    try {
      db.exec(
        "DROP TRIGGER strict_v2_resume_decisions_no_update; UPDATE strict_v2_resume_decisions SET receipt_sha256 = printf('%064d', 0) WHERE generation = 2",
      );
      expect(() => adaptVerifiedStrictV2GenerationHistory(db, 'root', binding)).toThrow();
    } finally {
      db.close();
    }
  });

  it.each([
    ['cost', "UPDATE cost_events SET cost_usd = cost_usd + 1 WHERE id = 'call'"],
    ['token total', "UPDATE cost_events SET total_tokens = 9 WHERE id = 'call'"],
    ['root status', "UPDATE runs SET status = 'running' WHERE id = 'root'"],
    ['child ownership', "UPDATE runs SET parent_run_id = NULL WHERE id = 'child'"],
    [
      'attempt identity',
      "UPDATE strict_v2_attempts SET process_identity = 'other' WHERE generation = 2",
    ],
    [
      'checkpoint digest',
      "UPDATE strict_v2_checkpoints SET checkpoint_sha256 = printf('%064d', 0)",
    ],
  ])('rejects a corrupted %s projection', (_label, sql) => {
    const db = fixture();
    try {
      db.exec('DROP TRIGGER IF EXISTS strict_v2_attempt_identity_immutable');
      db.exec(sql);
      expect(() => adaptVerifiedStrictV2GenerationHistory(db, 'root', binding)).toThrow();
    } finally {
      db.close();
    }
  });
});
