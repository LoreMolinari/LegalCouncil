import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { adaptVerifiedStrictV2History } from '../../src/db/strict-v2-adapter-validated.js';
import { diagnoseStrictV2UncertainHistory } from '../../src/services/strict-v2-experimental.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import {
  appendStrictV2Event,
  createStrictV2InitialHistory,
} from '../../src/db/strict-v2-journal.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { advanceTurn, createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type { StrictV2DispatchBound } from '../../src/types/strict-v2-dispatch.js';
import type { CostRecord } from '../../src/types/run-store.js';
import { strictV2InitialFixture } from './strict-v2-accepted-fixture.js';

const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

const bound: StrictV2DispatchBound = {
  version: 'strict-dispatch-bound-v1',
  bodySha256: 'a'.repeat(64),
  requestBytes: 123,
  costUpperBoundUsd: 1,
};

function fixture(
  path = ':memory:',
  cost: CostRecord | null = null,
  dispatchBound?: StrictV2DispatchBound,
): Database.Database {
  const { db, input } = strictV2InitialFixture(path);
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
  const writes = strictV2WorkerWrites({
    db,
    generation: 1,
    processIdentity: owner.processIdentity,
    handshakeNonceId: owner.handshakeId,
  });
  const write = (expectedRevision: number) => ({
    lease: { rootId: 'root', epoch: 1 },
    childId: 'child',
    expectedRevision,
  });
  const machine = createMachineState(
    input.snapshot.run.procedure,
    input.snapshot.run.root.profile,
    [],
  );
  machine.status = 'running';
  const turn = advanceTurn(machine);
  if (!turn) throw new Error('Missing turn');
  writes.openTurn(
    owner,
    write(1),
    save(machine, 1),
    openStrictTurn(turn, () => 1),
  );
  writes.dispatchActor(owner, write(2), 0, 'call', dispatchBound);
  writes.actorFailed(owner, write(3), 0, 'call', 'redacted', cost);
  strictV2Write(db, () => {
    const base = {
      rootId: 'root',
      generation: 1,
      workerPid: process.pid,
      processIdentity: owner.processIdentity,
      handshakeNonceId: owner.handshakeId,
      createdAt: 'later',
    };
    appendStrictV2Event(
      db,
      { ...base, operationId: 'drain', kind: 'drain', arguments: { state: 'drained' } },
      null,
    );
    appendStrictV2Event(db, { ...base, operationId: 'error', kind: 'error', arguments: {} }, null);
    db.exec(
      "UPDATE strict_v2_attempts SET state = 'draining'; UPDATE strict_v2_attempts SET state = 'drained', ended_at = 'later'; UPDATE runs SET status = 'errored' WHERE id = 'root'",
    );
  });
  return db;
}

function rewriteDispatchReceipt(
  db: Database.Database,
  receipt: unknown,
  updateEnvelope: boolean,
): void {
  const row = db
    .prepare("SELECT arguments_bytes FROM strict_v2_journal WHERE operation_type = 'call_dispatch'")
    .get() as { arguments_bytes: Buffer };
  const envelope = JSON.parse(row.arguments_bytes.toString()) as Record<string, any>;
  const receiptBytes = strictV2Encode(receipt);
  db.exec('DROP TRIGGER strict_v2_call_receipts_no_update');
  db.prepare(
    "UPDATE strict_v2_call_receipts SET receipt_bytes = ?, receipt_sha256 = ? WHERE phase = 'dispatch'",
  ).run(Buffer.from(receiptBytes.json), receiptBytes.sha256);
  if (!updateEnvelope) return;
  envelope.arguments.receipt = receipt;
  const bytes = strictV2Encode(envelope);
  db.exec(`DROP TRIGGER strict_v2_journal_no_update;
    DROP TRIGGER strict_v2_operation_receipts_no_update;`);
  db.prepare(
    "UPDATE strict_v2_journal SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_type = 'call_dispatch'",
  ).run(Buffer.from(bytes.json), bytes.sha256);
  db.prepare(
    "UPDATE strict_v2_operation_receipts SET arguments_bytes = ?, arguments_sha256 = ? WHERE kind = 'call_dispatch'",
  ).run(Buffer.from(bytes.json), bytes.sha256);
}

function rewriteFailure(
  db: Database.Database,
  mutate: (envelope: Record<string, any>) => void,
): void {
  const row = db
    .prepare("SELECT arguments_bytes FROM strict_v2_journal WHERE operation_type = 'call_failure'")
    .get() as { arguments_bytes: Buffer };
  const envelope = JSON.parse(row.arguments_bytes.toString()) as Record<string, any>;
  mutate(envelope);
  const bytes = strictV2Encode(envelope);
  const receipt = strictV2Encode(envelope.arguments.receipt);
  const checkpoint = strictV2Encode(envelope.child.checkpoint);
  db.exec(`DROP TRIGGER strict_v2_journal_no_update;
    DROP TRIGGER strict_v2_operation_receipts_no_update;
    DROP TRIGGER strict_v2_call_receipts_no_update;`);
  db.prepare(
    "UPDATE strict_v2_journal SET arguments_bytes = ?, arguments_sha256 = ?, checkpoint_sha256 = ? WHERE operation_type = 'call_failure'",
  ).run(Buffer.from(bytes.json), bytes.sha256, checkpoint.sha256);
  db.prepare(
    "UPDATE strict_v2_operation_receipts SET arguments_bytes = ?, arguments_sha256 = ? WHERE kind = 'call_failure'",
  ).run(Buffer.from(bytes.json), bytes.sha256);
  db.prepare(
    "UPDATE strict_v2_call_receipts SET receipt_bytes = ?, receipt_sha256 = ? WHERE phase = 'failure'",
  ).run(Buffer.from(receipt.json), receipt.sha256);
  db.prepare(
    "UPDATE strict_v2_checkpoints SET checkpoint_bytes = ?, checkpoint_sha256 = ? WHERE child_id = 'child'",
  ).run(Buffer.from(checkpoint.json), checkpoint.sha256);
}

describe('persisted uncertain failure diagnostic', () => {
  it.each([
    ['unknown cost', null, null],
    [
      'known cost without usage',
      { id: 'call', runId: 'child', provider: 'openai', model: 'm', costUsd: 0.01 },
      0.01,
    ],
    [
      'known cost with usage',
      {
        id: 'call',
        runId: 'child',
        provider: 'openai',
        model: 'm',
        costUsd: 0.000001,
        inputTokens: 1,
        outputTokens: 0,
      },
      0.000001,
    ],
  ] as const)('reopens %s and denies admission', (_label, cost, amount) => {
    const dir = mkdtempSync(join(tmpdir(), 'strict-v2-uncertain-'));
    const path = join(dir, 'history.db');
    const db = fixture(path, cost);
    try {
      db.close();
      const reopened = new Database(path);
      try {
        expect(diagnoseStrictV2UncertainHistory(reopened, 'root', binding)).toEqual({
          kind: 'uncertain',
          admissionAllowed: false,
          callId: 'call',
          childId: 'child',
          recordedCostUsd: amount,
        });
        expect(() => adaptVerifiedStrictV2History(reopened, 'root')).toThrow();
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['unknown cost', null, null],
    [
      'known cost',
      { id: 'call', runId: 'child', provider: 'openai', model: 'm', costUsd: 0.01 },
      0.01,
    ],
  ] as const)('reopens a bounded failure with %s and denies admission', (_label, cost, amount) => {
    const dir = mkdtempSync(join(tmpdir(), 'strict-v2-bounded-uncertain-'));
    const db = fixture(join(dir, 'history.db'), cost, bound);
    try {
      db.close();
      const reopened = new Database(join(dir, 'history.db'));
      try {
        expect(diagnoseStrictV2UncertainHistory(reopened, 'root', binding)).toEqual({
          kind: 'uncertain',
          admissionAllowed: false,
          callId: 'call',
          childId: 'child',
          recordedCostUsd: amount,
        });
        expect(() => adaptVerifiedStrictV2History(reopened, 'root')).toThrow();
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['invalid bound', { bound: { ...bound, bodySha256: 'bad' } }, true],
    ['extra receipt field', { bound, extra: true }, true],
    ['mismatched durable receipt', { bound: { ...bound, bodySha256: 'b'.repeat(64) } }, false],
    ['bound exceeding cap', { bound: { ...bound, costUpperBoundUsd: 3 } }, true],
  ])('rejects a rehashed bounded dispatch with %s', (_label, receipt, updateEnvelope) => {
    const db = fixture(':memory:', null, bound);
    try {
      rewriteDispatchReceipt(db, receipt, updateEnvelope);
      expect(() => diagnoseStrictV2UncertainHistory(db, 'root', binding)).toThrow();
    } finally {
      db.close();
    }
  });

  it.each([
    [
      'wrong checkpoint progress',
      (envelope: Record<string, any>) => {
        envelope.child.checkpoint.openTurn.actors[0].progress.error = 'different';
      },
    ],
    [
      'unexpected checkpoint mutation',
      (envelope: Record<string, any>) => {
        envelope.child.checkpoint.machine.turnsTaken = 50;
      },
    ],
    [
      'extra failure receipt field',
      (envelope: Record<string, any>) => {
        envelope.arguments.receipt.extra = true;
      },
    ],
  ])('rejects rehashed %s', (_label, mutate) => {
    const db = fixture();
    try {
      rewriteFailure(db, mutate);
      expect(() => diagnoseStrictV2UncertainHistory(db, 'root', binding)).toThrow();
    } finally {
      db.close();
    }
  });

  it('rejects a mismatched cost publication and compatibility', () => {
    const cost = { id: 'call', runId: 'child', provider: 'openai', model: 'm', costUsd: 0.01 };
    const db = fixture(':memory:', cost);
    try {
      expect(() =>
        diagnoseStrictV2UncertainHistory(db, 'root', { ...binding, credentialScope: 'other' }),
      ).toThrow();
      db.exec("UPDATE cost_events SET cost_usd = 0.02 WHERE id = 'call'");
      expect(() => diagnoseStrictV2UncertainHistory(db, 'root', binding)).toThrow();
    } finally {
      db.close();
    }
  });
});
