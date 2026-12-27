import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { adaptVerifiedStrictV2History } from '../../src/db/strict-v2-adapter-validated.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import {
  createStrictV2InitialHistory,
  appendStrictV2Event,
} from '../../src/db/strict-v2-journal.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { advanceTurn, createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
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
  mode: 'dispatch' | 'failure' | 'null-cost',
): void {
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
  const writes = strictV2WorkerWrites({
    db,
    generation: 1,
    processIdentity: 'test-process',
    handshakeNonceId: 'nonce',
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
  if (mode === 'failure') writes.actorFailed(owner, write(3), 0, 'call', 'uncertain', null);
  if (mode === 'null-cost')
    writes.actorSucceeded(
      owner,
      write(3),
      0,
      'call',
      { content: 'answer', actType: 'written', isAiGenerated: true },
      null,
      false,
    );
  strictV2Write(db, () => {
    const base = {
      rootId: 'root',
      generation: 1,
      workerPid: process.pid,
      processIdentity: 'test-process',
      handshakeNonceId: 'nonce',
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

function accepted(db: Database.Database): boolean {
  try {
    return validateStrictV2History(adaptVerifiedStrictV2History(db, 'root'), binding).ok;
  } catch {
    return false;
  }
}

describe('verified file-backed strict v2 history', () => {
  it.each(['clean', 'dispatch', 'failure', 'null-cost'] as const)(
    'reopens a %s history and fails closed unless it is a clean boundary',
    (mode) => {
      const dir = mkdtempSync(join(tmpdir(), 'strict-v2-verified-'));
      const path = join(dir, 'history.db');
      const { db, input } = strictV2InitialFixture(path);
      try {
        if (mode === 'clean') publishAcceptedActorHistory(db, input);
        else uncertainHistory(db, input, mode);
        db.close();
        const reopened = new Database(path);
        try {
          expect(accepted(reopened)).toBe(mode === 'clean');
        } finally {
          reopened.close();
        }
      } finally {
        if (db.open) db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
