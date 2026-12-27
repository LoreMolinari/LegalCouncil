import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { recordGenerationPricingEvidence } from '../../src/db/generation-pricing-evidence.js';
import { adaptStrictV2RawHistory } from '../../src/db/strict-v2-adapter.js';
import { adaptVerifiedStrictV2History } from '../../src/db/strict-v2-adapter-validated.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import {
  appendStrictV2Event,
  createStrictV2InitialHistory,
} from '../../src/db/strict-v2-journal.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { advanceTurn, createMachineState } from '../../src/engine/state-machine.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { diagnoseStrictV2UncertainHistory } from '../../src/services/strict-v2-experimental.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';

const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

function uncertainHistory(
  db: Database.Database,
  input: ReturnType<typeof strictV2InitialFixture>['input'],
): void {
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
  writes.dispatchActor(owner, write(2), 0, 'call');
  writes.actorFailed(owner, write(3), 0, 'call', 'redacted', null);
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
}

function recordEvidence(db: Database.Database): void {
  strictV2Write(db, () =>
    recordGenerationPricingEvidence(db, {
      rootId: 'root',
      generation: 1,
      evidence: { version: 'example-v1' },
    }),
  );
}

describe('verified single-generation pricing evidence', () => {
  it('preserves the legacy settlement hash and rejects unmarked evidence after reopening', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strict-v2-pricing-adapter-'));
    const path = join(dir, 'history.db');
    const { db, input } = strictV2InitialFixture(path);
    try {
      publishAcceptedActorHistory(db, input);
      const legacy = adaptStrictV2RawHistory(db, 'root');
      const verified = adaptVerifiedStrictV2History(db, 'root');
      expect(verified).toEqual(legacy);
      expect(strictV2Encode(verified).sha256).toBe(strictV2Encode(legacy).sha256);
      expect(validateStrictV2History(verified, binding).ok).toBe(true);
      expect(db.transaction(() => adaptVerifiedStrictV2History(db, 'root'))()).toEqual(verified);
      recordEvidence(db);
      expect(strictV2Encode(adaptStrictV2RawHistory(db, 'root')).sha256).toBe(
        strictV2Encode(legacy).sha256,
      );
      expect(() => adaptVerifiedStrictV2History(db, 'root')).toThrow(/Unmarked generation pricing/);
      expect(() => db.transaction(() => adaptVerifiedStrictV2History(db, 'root'))()).toThrow(
        /Unmarked generation pricing/,
      );
      db.close();
      const reopened = new Database(path);
      try {
        expect(() => adaptVerifiedStrictV2History(reopened, 'root')).toThrow(
          /Unmarked generation pricing/,
        );
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects unmarked evidence in the uncertain diagnostic without changing legacy behavior', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      uncertainHistory(db, input);
      const expected = {
        kind: 'uncertain',
        admissionAllowed: false,
        callId: 'call',
        childId: 'child',
        recordedCostUsd: null,
      };
      expect(diagnoseStrictV2UncertainHistory(db, 'root', binding)).toEqual(expected);
      expect(db.transaction(() => diagnoseStrictV2UncertainHistory(db, 'root', binding))()).toEqual(
        expected,
      );
      recordEvidence(db);
      expect(() => diagnoseStrictV2UncertainHistory(db, 'root', binding)).toThrow(
        /Unmarked generation pricing/,
      );
      expect(() =>
        db.transaction(() => diagnoseStrictV2UncertainHistory(db, 'root', binding))(),
      ).toThrow(/Unmarked generation pricing/);
    } finally {
      db.close();
    }
  });

  it.each([
    ['missing marker', 'DELETE FROM _migrations WHERE version = 19'],
    ['invalid marker', "UPDATE _migrations SET checksum = 'bad' WHERE version = 19"],
    ['missing trigger', 'DROP TRIGGER strict_v2_generation_pricing_evidence_no_delete'],
    ['temporary shadow', 'CREATE TEMP TABLE strict_v2_generation_pricing_evidence (value TEXT)'],
  ])('rejects a %s in both verified paths', (_label, sql) => {
    const { db, input } = strictV2InitialFixture();
    try {
      uncertainHistory(db, input);
      db.exec(sql);
      expect(() => adaptVerifiedStrictV2History(db, 'root')).toThrow(/schema unavailable/);
      expect(() => diagnoseStrictV2UncertainHistory(db, 'root', binding)).toThrow(
        /schema unavailable/,
      );
    } finally {
      db.close();
    }
  });
});
