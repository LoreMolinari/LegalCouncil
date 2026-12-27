import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import {
  appendStrictV2Event,
  createStrictV2InitialHistory,
} from '../../src/db/strict-v2-journal.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import {
  checkStrictV2SettlementLease,
  inspectStrictV2MockTerminalEvidence,
  settleStrictV2OfflineMock,
  settleStrictV2Root,
} from '../../src/db/strict-v2-root-settlement.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { canonicalJson, canonicalJsonSha256 } from '../../src/db/strict-v2-canonical.js';
import { STRICT_V2_VERSION16_EXPECTATIONS } from '../../src/db/strict-v2-attempt-migration.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import {
  validateStrictV2History,
  validateStrictV2TerminalHistory,
} from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { strictSentenza } from '../../src/engine/strict-worker-sentenza.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { callDrained } from '../../src/engine/strict-worker-transport.js';
import type { ChildTerminal } from '../../src/types/run-store.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import { strictV2InitialFixture } from './strict-v2-accepted-fixture.js';
import type { StrictV2History } from '../../src/types/strict-v2-history.js';
import {
  readVerifiedStrictV2FinalSettlement,
  STRICT_V2_UNPRICED_STOP_MESSAGE,
} from '../../src/db/strict-v2-final-settlement.js';
import { recordGenerationPricingEvidence } from '../../src/db/generation-pricing-evidence.js';
import { verifyStrictV2FinalSettlement } from '../../src/engine/strict-validator-v2-settlement.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

let db: Database.Database;
afterEach(() => db?.close());

function fixture(
  status: ChildTerminal['status'],
  drain = true,
  path = ':memory:',
  mock = false,
  finish = true,
): void {
  const result = strictV2InitialFixture(path);
  db = result.db;
  if (mock) {
    Object.assign(result.input.snapshot.run.provider, {
      provider: 'mock',
      baseUrl: '',
      model: 'mock',
      credentialScope: '',
      extraBody: {},
    });
    result.input.snapshot.pricing = {
      version: 'token-v1',
      inputUsdPerMillion: 0,
      outputUsdPerMillion: 0,
    };
    result.input.snapshot.run.pricing = { ...result.input.snapshot.pricing };
  }
  db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid);
  strictV2Write(db, () => createStrictV2InitialHistory(db, result.input));
  const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
  const writes = strictV2WorkerWrites({
    db,
    generation: 1,
    processIdentity: owner.processIdentity,
    handshakeNonceId: owner.handshakeId,
  });
  const state = createMachineState(
    result.input.snapshot.run.procedure,
    result.input.snapshot.run.root.profile,
    [],
  );
  state.status = status;
  if (finish)
    writes.finishChild(
      owner,
      { lease: { rootId: 'root', epoch: 1 }, childId: 'child', expectedRevision: 1 },
      save(state, 0),
      { status, sentenza: strictSentenza(state, 'child') },
    );
  if (drain)
    strictV2Write(db, () => {
      appendStrictV2Event(
        db,
        {
          rootId: 'root',
          generation: 1,
          workerPid: owner.pid,
          processIdentity: owner.processIdentity,
          handshakeNonceId: owner.handshakeId,
          operationId: 'drain',
          kind: 'drain',
          arguments: { state: 'drained' },
          createdAt: 'later',
        },
        null,
      );
      db.exec(
        "UPDATE strict_v2_attempts SET state = 'draining'; UPDATE strict_v2_attempts SET state = 'drained', ended_at = 'later'",
      );
    });
}

const validateTerminal = (history: StrictV2History) =>
  validateStrictV2TerminalHistory(history, {
    engineRevision: 'strict-worker-v1',
    pricingVersion: 'token-v1',
    credentialScope: '',
  });

const generations = { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory };

function replaceOwnerWithDeadPid(): {
  rootId: string;
  generation: number;
  workerPid: number;
  processIdentity: string;
  handshakeNonceId: string;
} {
  const child = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' });
  if (child.status !== 0 || !child.pid) throw new Error('Unable to create exited worker');
  const lease = {
    rootId: 'root',
    generation: 1,
    workerPid: child.pid,
    processIdentity: 'test-process',
    handshakeNonceId: 'nonce',
  };
  db.exec(`DROP TRIGGER strict_v2_attempt_identity_immutable;
    DROP TRIGGER strict_v2_journal_no_update;
    DROP TRIGGER strict_v2_operation_receipts_no_update;`);
  db.prepare('UPDATE runs SET owner_pid = ? WHERE id = ?').run(child.pid, 'root');
  db.prepare('UPDATE strict_v2_attempts SET worker_pid = ?').run(child.pid);
  const rows = db.prepare('SELECT operation_id, arguments_bytes FROM strict_v2_journal').all() as {
    operation_id: string;
    arguments_bytes: Buffer;
  }[];
  for (const row of rows) {
    const envelope = JSON.parse(row.arguments_bytes.toString()) as Record<string, unknown>;
    envelope.workerPid = child.pid;
    const bytes = Buffer.from(canonicalJson(envelope));
    const hash = canonicalJsonSha256(envelope);
    db.prepare(
      'UPDATE strict_v2_journal SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = ?',
    ).run(bytes, hash, row.operation_id);
    db.prepare(
      'UPDATE strict_v2_operation_receipts SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = ?',
    ).run(bytes, hash, row.operation_id);
  }
  for (const name of [
    'strict_v2_attempt_identity_immutable',
    'strict_v2_journal_no_update',
    'strict_v2_operation_receipts_no_update',
  ]) {
    const sql = STRICT_V2_VERSION16_EXPECTATIONS.protections.find(
      (definition) => definition.name === name,
    )?.sql;
    if (!sql) throw new Error(`Missing trigger ${name}`);
    db.exec(sql);
  }
  return lease;
}

function inspect(): { replayValid: boolean; reservationRetained: true } {
  return inspectStrictV2MockTerminalEvidence(db, 'root', validateTerminal);
}

function evidence(): unknown {
  const tables = [
    'runs',
    'strict_v2_roots',
    'strict_v2_attempts',
    'strict_v2_checkpoints',
    'strict_v2_journal',
    'strict_v2_operation_receipts',
    'strict_v2_call_receipts',
    'strict_v2_final_settlements',
    'cost_events',
    'run_outcomes',
  ];
  return tables.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}

describe('strict v2 root settlement', () => {
  it('records a clean interruption and reserves the full cap on experimental resume', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-resume-'));
    try {
      fixture('stopped', true, join(directory, 'history.sqlite'), true, false);
      const lease = replaceOwnerWithDeadPid();
      expect(settleStrictV2OfflineMock(db, lease, generations)).toEqual({
        status: 'errored',
        spendUsd: 0,
      });
      expect(db.prepare('SELECT * FROM strict_v2_final_settlements').all()).toEqual([]);
      expect(sumRunningCaps(db)).toBe(0);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'child'").pluck().get()).toBe(
        'running',
      );
      expect(
        db
          .prepare('SELECT operation_type FROM strict_v2_journal ORDER BY root_revision')
          .pluck()
          .all(),
      ).toEqual(['launch', 'drain', 'error']);
      const compatibility = {
        engineRevision: 'strict-worker-v1' as const,
        pricingVersion: 'token-v1' as const,
        credentialScope: '',
      };
      const preview = previewStrictV2(
        db,
        'root',
        compatibility,
        validateStrictV2History,
        readStrictV2AdmissionBudget,
        generations,
        validateStrictV2GenerationPolicy,
      );
      expect(preview.replayValid).toBe(true);
      const result = admitExperimentalStrictV2(
        db,
        {
          version: 2,
          rootId: 'root',
          requestId: 'resume-request',
          previewToken: preview.previewToken,
          approvedCapUsd: 2,
          confirmCost: true,
          acknowledgeUncertainCharges: true,
        },
        {
          compatibility,
          validate: validateStrictV2History,
          generations,
          validateGenerations: validateStrictV2GenerationPolicy,
          owner: { processIdentity: 'resume-owner', handshakeNonceId: 'resume-nonce' },
          operationId: 'resume-operation',
        },
        readStrictV2AdmissionBudget,
      );
      expect(result.receipt.decision).toBe('accepted');
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
      expect(db.prepare('SELECT active_generation FROM strict_v2_roots').pluck().get()).toBe(2);
    } finally {
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rolls back the interruption journal if root publication fails', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-interruption-'));
    try {
      fixture('stopped', true, join(directory, 'history.sqlite'), true, false);
      const lease = replaceOwnerWithDeadPid();
      db.exec(`CREATE TRIGGER test_interruption_failure BEFORE UPDATE OF status ON runs
        WHEN OLD.id = 'root' BEGIN SELECT RAISE(ABORT, 'injected interruption failure'); END;`);
      const before = evidence();
      expect(() => settleStrictV2OfflineMock(db, lease, generations)).toThrow(
        /injected interruption failure/,
      );
      expect(evidence()).toEqual(before);
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects an inconsistent child projection at a clean interruption', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-child-'));
    try {
      fixture('stopped', true, join(directory, 'history.sqlite'), true, false);
      const lease = replaceOwnerWithDeadPid();
      db.exec("UPDATE runs SET status = 'errored' WHERE id = 'child'");
      const before = evidence();
      expect(() => settleStrictV2OfflineMock(db, lease, generations)).toThrow(/child settlement/);
      expect(evidence()).toEqual(before);
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['non-mock snapshot', true, false],
    ['missing drain', false, true],
  ] as const)('refuses settlement for %s', (_reason, drain, mock) => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-invalid-'));
    try {
      fixture('stopped', drain, join(directory, 'history.sqlite'), mock);
      const lease = replaceOwnerWithDeadPid();
      const before = evidence();
      expect(() => settleStrictV2OfflineMock(db, lease, generations)).toThrow();
      expect(evidence()).toEqual(before);
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['stopped'] as const)(
    'atomically settles a replayed offline %s root after its owner exits',
    (status) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-real-'));
      try {
        fixture(status, true, join(directory, 'history.sqlite'), true);
        const lease = replaceOwnerWithDeadPid();
        expect(settleStrictV2OfflineMock(db, lease, generations)).toEqual({ status, spendUsd: 0 });
        expect(sumRunningCaps(db)).toBe(0);
        expect(db.prepare('SELECT id, status, completed_at FROM runs ORDER BY id').all()).toEqual([
          expect.objectContaining({ id: 'child', status, completed_at: expect.any(String) }),
          expect.objectContaining({ id: 'root', status, completed_at: expect.any(String) }),
        ]);
        expect(() => settleStrictV2OfflineMock(db, lease, generations)).toThrow();
        db.close();
        db = new Database(join(directory, 'history.sqlite'));
        prepareStrictV2Writer(db);
        expect(sumRunningCaps(db)).toBe(0);
        expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe(status);
        expect(
          readVerifiedStrictV2FinalSettlement(
            db,
            'root',
            generations,
            verifyStrictV2FinalSettlement,
          ),
        ).toMatchObject({ rootId: 'root', status, children: [{ id: 'child', status }] });
        expect(() =>
          readVerifiedStrictV2FinalSettlement(db, 'root', generations, (input, binding) =>
            verifyStrictV2FinalSettlement(
              { ...input, receipt: { ...input.receipt, historySha256: '0'.repeat(64) } },
              binding,
            ),
          ),
        ).toThrow();
        expect(() => db.exec('DELETE FROM strict_v2_final_settlements')).toThrow(/append-only/);
        expect(() => db.exec('UPDATE strict_v2_final_settlements SET generation = 1')).toThrow(
          /append-only/,
        );
      } finally {
        if (db?.open) db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it('rejects inconsistent final projections and missing receipts', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-reconcile-'));
    try {
      fixture('stopped', true, join(directory, 'history.sqlite'), true);
      const lease = replaceOwnerWithDeadPid();
      expect(() =>
        readVerifiedStrictV2FinalSettlement(db, 'root', generations, verifyStrictV2FinalSettlement),
      ).toThrow();
      settleStrictV2OfflineMock(db, lease, generations);
      db.prepare("UPDATE runs SET completed_at = 'changed' WHERE id = 'child'").run();
      expect(() =>
        readVerifiedStrictV2FinalSettlement(db, 'root', generations, verifyStrictV2FinalSettlement),
      ).toThrow();
    } finally {
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('verifies a stopped root that records the unpriced-stop reason and nothing else', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-stop-reason-'));
    try {
      fixture('stopped', true, join(directory, 'history.sqlite'), true);
      settleStrictV2OfflineMock(db, replaceOwnerWithDeadPid(), generations);
      const verify = () =>
        readVerifiedStrictV2FinalSettlement(db, 'root', generations, verifyStrictV2FinalSettlement);
      // A stop recorded by an older build has no message and still verifies.
      expect(verify()).toMatchObject({ status: 'stopped' });
      const setMessage = (id: string, message: string | null) =>
        db.prepare('UPDATE runs SET error_message = ? WHERE id = ?').run(message, id);
      setMessage('root', STRICT_V2_UNPRICED_STOP_MESSAGE);
      expect(verify()).toMatchObject({ status: 'stopped' });
      setMessage('root', 'Some other text');
      expect(verify).toThrow();
      setMessage('root', null);
      setMessage('child', STRICT_V2_UNPRICED_STOP_MESSAGE);
      expect(verify).toThrow();
    } finally {
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects unmarked pricing evidence when verifying a committed settlement', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-pricing-'));
    try {
      fixture('stopped', true, join(directory, 'history.sqlite'), true);
      const lease = replaceOwnerWithDeadPid();
      settleStrictV2OfflineMock(db, lease, generations);
      const receipt = readVerifiedStrictV2FinalSettlement(
        db,
        'root',
        generations,
        verifyStrictV2FinalSettlement,
      );
      strictV2Write(db, () =>
        recordGenerationPricingEvidence(db, {
          rootId: 'root',
          generation: 1,
          evidence: { version: 'unexpected' },
        }),
      );
      expect(() =>
        readVerifiedStrictV2FinalSettlement(db, 'root', generations, verifyStrictV2FinalSettlement),
      ).toThrow();
      expect(db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(1);
      expect(receipt.rootId).toBe('root');
    } finally {
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('retains the reservation when receipt protections are missing', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-schema-'));
    try {
      fixture('stopped', true, join(directory, 'history.sqlite'), true);
      const lease = replaceOwnerWithDeadPid();
      db.exec('DROP TRIGGER strict_v2_final_settlements_no_delete');
      const before = evidence();
      expect(() => settleStrictV2OfflineMock(db, lease, generations)).toThrow();
      expect(evidence()).toEqual(before);
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects a corrupted receipt digest even with intact protections', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-digest-'));
    try {
      fixture('stopped', true, join(directory, 'history.sqlite'), true);
      settleStrictV2OfflineMock(db, replaceOwnerWithDeadPid(), generations);
      const trigger = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE name = 'strict_v2_final_settlements_no_update'",
        )
        .pluck()
        .get() as string;
      db.exec('DROP TRIGGER strict_v2_final_settlements_no_update');
      db.prepare('UPDATE strict_v2_final_settlements SET receipt_sha256 = ?').run('0'.repeat(64));
      db.exec(trigger);
      expect(() =>
        readVerifiedStrictV2FinalSettlement(db, 'root', generations, verifyStrictV2FinalSettlement),
      ).toThrow();
    } finally {
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rolls back writes attempted during final receipt verification', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-read-'));
    try {
      fixture('stopped', true, join(directory, 'history.sqlite'), true);
      settleStrictV2OfflineMock(db, replaceOwnerWithDeadPid(), generations);
      const before = evidence();
      expect(() =>
        readVerifiedStrictV2FinalSettlement(db, 'root', generations, (input, binding) => {
          db.prepare("UPDATE runs SET heartbeat_at = 'changed' WHERE id = 'root'").run();
          return verifyStrictV2FinalSettlement(input, binding);
        }),
      ).toThrow();
      expect(evidence()).toEqual(before);
    } finally {
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses nested receipt verification without invoking either callback', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-nested-'));
    try {
      fixture('stopped', true, join(directory, 'history.sqlite'), true);
      settleStrictV2OfflineMock(db, replaceOwnerWithDeadPid(), generations);
      const before = evidence();
      let invoked = false;
      db.transaction(() => {
        expect(() =>
          readVerifiedStrictV2FinalSettlement(
            db,
            'root',
            {
              ...generations,
              verify(history, compatibility) {
                invoked = true;
                db.prepare("UPDATE runs SET heartbeat_at = 'changed' WHERE id = 'root'").run();
                return verifyStrictV2GenerationHistory(history, compatibility);
              },
            },
            (input, binding) => {
              invoked = true;
              db.prepare("UPDATE runs SET heartbeat_at = 'changed' WHERE id = 'root'").run();
              return verifyStrictV2FinalSettlement(input, binding);
            },
          ),
        ).toThrow(/cannot nest/);
        expect(evidence()).toEqual(before);
      })();
      expect(invoked).toBe(false);
      expect(evidence()).toEqual(before);
    } finally {
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects a stopped-at-cap child when zero spend cannot reach its positive cap', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-cap-'));
    try {
      fixture('stopped_at_cap', true, join(directory, 'history.sqlite'), true);
      const lease = replaceOwnerWithDeadPid();
      const before = evidence();
      expect(() => settleStrictV2OfflineMock(db, lease, generations)).toThrow();
      expect(evidence()).toEqual(before);
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('retains the full reservation for a live owner or a competing execution claim', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-claim-'));
    try {
      fixture('stopped', true, join(directory, 'history.sqlite'), true);
      const live = {
        rootId: 'root',
        generation: 1,
        workerPid: process.pid,
        processIdentity: 'test-process',
        handshakeNonceId: 'nonce',
      };
      expect(() => settleStrictV2OfflineMock(db, live, generations)).toThrow();
      const lease = replaceOwnerWithDeadPid();
      const claim = claimStrictV2Execution(db, 'root');
      try {
        expect(() => settleStrictV2OfflineMock(db, lease, generations)).toThrow();
        expect(sumRunningCaps(db)).toBe(2);
      } finally {
        claim.release();
      }
      expect(settleStrictV2OfflineMock(db, lease, generations).status).toBe('stopped');
    } finally {
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rolls back every child publication when root settlement fails', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-rollback-'));
    try {
      fixture('stopped', true, join(directory, 'history.sqlite'), true);
      const lease = replaceOwnerWithDeadPid();
      db.exec(`CREATE TRIGGER test_root_failure BEFORE UPDATE OF status ON runs
        WHEN OLD.id = 'root' BEGIN SELECT RAISE(ABORT, 'injected root failure'); END;`);
      const before = evidence();
      expect(() => settleStrictV2OfflineMock(db, lease, generations)).toThrow(
        /injected root failure/,
      );
      expect(evidence()).toEqual(before);
      expect(sumRunningCaps(db)).toBe(2);
      db.exec('DROP TRIGGER test_root_failure');
      expect(settleStrictV2OfflineMock(db, lease, generations).status).toBe('stopped');
    } finally {
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rolls back writes attempted by the trusted replay dependency', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-replay-'));
    try {
      fixture('stopped', true, join(directory, 'history.sqlite'), true);
      const lease = replaceOwnerWithDeadPid();
      const before = evidence();
      expect(() =>
        settleStrictV2OfflineMock(db, lease, {
          ...generations,
          verify(history, compatibility) {
            const state = verifyStrictV2GenerationHistory(history, compatibility);
            db.prepare("UPDATE runs SET heartbeat_at = 'tampered' WHERE id = 'root'").run();
            return state;
          },
        }),
      ).toThrow(/replay changed/);
      expect(evidence()).toEqual(before);
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rechecks the complete lease and terminal replay under an immediate transaction', () => {
    fixture('stopped', true, ':memory:', true);
    const lease = {
      rootId: 'root',
      generation: 1,
      workerPid: process.pid,
      processIdentity: 'test-process',
      handshakeNonceId: 'nonce',
    };
    const before = evidence();
    expect(checkStrictV2SettlementLease(db, lease, validateTerminal)).toBe(true);
    for (const invalid of [
      { ...lease, rootId: 'wrong' },
      { ...lease, generation: 2 },
      { ...lease, workerPid: process.pid + 1 },
      { ...lease, processIdentity: 'wrong' },
      { ...lease, handshakeNonceId: 'wrong' },
    ]) {
      expect(checkStrictV2SettlementLease(db, invalid, validateTerminal)).toBe(false);
    }
    expect(checkStrictV2SettlementLease(db, lease, () => ({ ok: false, reason: 'invalid' }))).toBe(
      false,
    );
    expect(db.transaction(() => checkStrictV2SettlementLease(db, lease, validateTerminal))()).toBe(
      false,
    );
    expect(evidence()).toEqual(before);
    expect(sumRunningCaps(db)).toBe(2);
  });

  it('diagnoses a replayable offline-mock marker after reopening without authorizing release', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-'));
    const path = join(directory, 'history.sqlite');
    try {
      fixture('stopped', true, path, true);
      const before = evidence();
      expect(inspect()).toEqual({ replayValid: true, reservationRetained: true });
      expect(evidence()).toEqual(before);
      db.close();
      db = new Database(path);
      expect(inspect()).toEqual({ replayValid: true, reservationRetained: true });
      expect(() => settleStrictV2Root(db, 'root')).toThrow(/reservation retained/);
      expect(sumRunningCaps(db)).toBe(2);
      expect(evidence()).toEqual(before);
    } finally {
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['missing drain', false, true],
    ['non-mock snapshot', true, false],
  ] as const)('rejects %s without changing file-backed evidence', (_reason, drain, mock) => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-'));
    try {
      fixture('stopped', drain, join(directory, 'history.sqlite'), mock);
      const before = evidence();
      expect(inspect()).toEqual({ replayValid: false, reservationRetained: true });
      expect(sumRunningCaps(db)).toBe(2);
      expect(evidence()).toEqual(before);
    } finally {
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['owner mismatch', "UPDATE runs SET owner_pid = 123 WHERE id = 'root'"],
    ['cap mismatch', "UPDATE runs SET cost_cap_usd = 1 WHERE id = 'root'"],
    [
      'checkpoint corruption',
      "UPDATE strict_v2_checkpoints SET checkpoint_sha256 = printf('%064d', 0)",
    ],
    ['missing schema protection', 'DROP TRIGGER strict_v2_attempt_identity_immutable'],
  ])('rejects %s while preserving the reservation', (_reason, sql) => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-settlement-'));
    try {
      fixture('stopped', true, join(directory, 'history.sqlite'), true);
      db.exec(sql);
      const before = evidence();
      expect(inspect()).toEqual({ replayValid: false, reservationRetained: true });
      expect(sumRunningCaps(db)).toBeGreaterThan(0);
      expect(evidence()).toEqual(before);
    } finally {
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects validator exceptions, false success, and nested transactions', () => {
    fixture('stopped', true, ':memory:', true);
    const before = evidence();
    expect(
      inspectStrictV2MockTerminalEvidence(db, 'root', () => {
        throw new Error('validator unavailable');
      }),
    ).toEqual({ replayValid: false, reservationRetained: true });
    expect(
      inspectStrictV2MockTerminalEvidence(db, 'root', () => ({
        ok: true,
        spendUsd: 0,
        historySha256: 'forged',
      })),
    ).toEqual({ replayValid: false, reservationRetained: true });
    expect(db.transaction(inspect)()).toEqual({ replayValid: false, reservationRetained: true });
    expect(evidence()).toEqual(before);
    expect(sumRunningCaps(db)).toBe(2);
  });

  it('rejects a forged successful validator for a nonterminal child', () => {
    fixture('stopped', true, ':memory:', true);
    const finish = db
      .prepare("SELECT arguments_bytes FROM strict_v2_journal WHERE operation_type = 'finish'")
      .get() as { arguments_bytes: Buffer };
    const envelope = JSON.parse(finish.arguments_bytes.toString()) as {
      child: { checkpoint: { terminal: unknown } };
    };
    envelope.child.checkpoint.terminal = null;
    const checkpoint = strictV2Encode(envelope.child.checkpoint);
    db.prepare('UPDATE strict_v2_checkpoints SET checkpoint_bytes = ?, checkpoint_sha256 = ?').run(
      Buffer.from(checkpoint.json),
      checkpoint.sha256,
    );
    const before = evidence();
    expect(
      inspectStrictV2MockTerminalEvidence(db, 'root', (history) => ({
        ok: true,
        spendUsd: 0,
        historySha256: strictV2Encode(history.journal).sha256,
      })),
    ).toEqual({ replayValid: false, reservationRetained: true });
    expect(evidence()).toEqual(before);
    expect(sumRunningCaps(db)).toBe(2);
  });

  it('rejects inconsistent root publication without releasing its cap', () => {
    fixture('stopped', true, ':memory:', true);
    db.exec("UPDATE runs SET completed_at = 'unexpected' WHERE id = 'root'");
    const before = evidence();
    expect(inspect()).toEqual({ replayValid: false, reservationRetained: true });
    expect(evidence()).toEqual(before);
    expect(sumRunningCaps(db)).toBe(2);
  });

  it.each(['inspection', 'lease check'] as const)(
    'rolls back a validator write during %s',
    (operation) => {
      fixture('stopped', true, ':memory:', true);
      const before = evidence();
      const validate = (history: StrictV2History) => {
        db.prepare("UPDATE runs SET status = 'completed' WHERE id = 'root'").run();
        return validateTerminal(history);
      };
      if (operation === 'inspection') {
        expect(inspectStrictV2MockTerminalEvidence(db, 'root', validate)).toEqual({
          replayValid: false,
          reservationRetained: true,
        });
      } else {
        expect(
          checkStrictV2SettlementLease(
            db,
            {
              rootId: 'root',
              generation: 1,
              workerPid: process.pid,
              processIdentity: 'test-process',
              handshakeNonceId: 'nonce',
            },
            validate,
          ),
        ).toBe(false);
      }
      expect(evidence()).toEqual(before);
      expect(sumRunningCaps(db)).toBe(2);
    },
  );

  it.each(['completed', 'stopped', 'stopped_at_cap'] as const)(
    'retains the reservation despite a drained marker and %s child',
    (status) => {
      fixture(status);
      const before = evidence();
      expect(sumRunningCaps(db)).toBe(2);
      expect(() => settleStrictV2Root(db, 'root')).toThrow(/unsupported.*reservation retained/);
      expect(evidence()).toEqual(before);
      expect(sumRunningCaps(db)).toBe(2);
    },
  );

  it('retains the reservation for an active attempt', () => {
    fixture('stopped', false);
    const before = evidence();
    expect(() => settleStrictV2Root(db, 'root')).toThrow(/unsupported/);
    expect(evidence()).toEqual(before);
    expect(sumRunningCaps(db)).toBe(2);
  });

  it('does not modify an enclosing transaction', () => {
    fixture('stopped');
    const before = evidence();
    db.transaction(() => {
      expect(() => settleStrictV2Root(db, 'root')).toThrow(/unsupported/);
      expect(evidence()).toEqual(before);
    })();
    expect(sumRunningCaps(db)).toBe(2);
  });

  it('fails closed for an unknown root', () => {
    fixture('stopped');
    const before = evidence();
    expect(() => settleStrictV2Root(db, 'unknown')).toThrow(/unsupported/);
    expect(evidence()).toEqual(before);
  });

  it('retains the reservation when a drain marker precedes transport completion', async () => {
    fixture('stopped', false, ':memory:', true);
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let finished = false;
    const pending = callDrained(
      {
        callOnce: async () => {
          entered();
          await held;
          finished = true;
          return { content: 'answer', isAiGenerated: true, costComplete: true };
        },
        drain: async () => {},
      },
      { role: 'judge', tier: 1, prompt: 'test' },
    );
    try {
      await started;
      publishStrictV2Drain(db, {
        rootId: 'root',
        generation: 1,
        workerPid: process.pid,
        processIdentity: 'test-process',
        handshakeNonceId: 'nonce',
        transportDrained: true,
      });
      expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('drained');
      expect(finished).toBe(false);
      expect(inspect()).toEqual({ replayValid: true, reservationRetained: true });
      const before = evidence();
      expect(() => settleStrictV2Root(db, 'root')).toThrow(/unsupported.*reservation retained/);
      expect(evidence()).toEqual(before);
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      release();
      await pending;
    }
  });
});
