import { writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import {
  appendStrictV2Event,
  createStrictV2InitialHistory,
} from '../../src/db/strict-v2-journal.js';
import { settleStrictV2OfflineMock } from '../../src/db/strict-v2-root-settlement.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { strictSentenza } from '../../src/engine/strict-worker-sentenza.js';
import { save } from '../../src/engine/strict-worker-state.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const [path, mode, ownerPid] = process.argv.slice(2);
if (!path || !mode) throw new Error('Expected database and crash mode');

if (mode === 'fixture-terminal' || mode === 'fixture-interruption') {
  const { db, input } = strictV2InitialFixture(path);
  Object.assign(input.snapshot.run.provider, {
    provider: 'mock',
    baseUrl: '',
    model: 'mock',
    credentialScope: '',
    extraBody: {},
  });
  input.snapshot.pricing = {
    version: 'token-v1',
    inputUsdPerMillion: 0,
    outputUsdPerMillion: 0,
  };
  input.snapshot.run.pricing = { ...input.snapshot.pricing };
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  if (mode === 'fixture-terminal') {
    const state = createMachineState(
      input.snapshot.run.procedure,
      input.snapshot.run.root.profile,
      [],
    );
    state.status = 'stopped';
    strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'nonce',
    }).finishChild(
      { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' },
      { lease: { rootId: 'root', epoch: 1 }, childId: 'child', expectedRevision: 1 },
      save(state, 0),
      { status: 'stopped', sentenza: strictSentenza(state, 'child') },
    );
  }
  strictV2Write(db, () => {
    appendStrictV2Event(
      db,
      {
        rootId: 'root',
        generation: 1,
        workerPid: process.pid,
        processIdentity: 'test-process',
        handshakeNonceId: 'nonce',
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
  db.close();
  process.exit(0);
}
if (!ownerPid) throw new Error('Expected owner');
const db = new Database(path, { fileMustExist: true });
prepareStrictV2Writer(db);

function block(): void {
  writeSync(1, `${mode}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

if (mode !== 'committed') {
  const trigger = {
    receipt: "AFTER INSERT ON main.strict_v2_final_settlements WHEN NEW.root_id = 'root'",
    child: "AFTER UPDATE OF status ON main.runs WHEN NEW.id = 'child'",
    root: "AFTER UPDATE OF status ON main.runs WHEN NEW.id = 'root'",
    revision: "AFTER UPDATE OF root_revision ON main.strict_v2_roots WHEN NEW.root_id = 'root'",
    journal: "AFTER INSERT ON main.strict_v2_journal WHEN NEW.operation_type = 'error'",
    operation: "AFTER INSERT ON main.strict_v2_operation_receipts WHEN NEW.kind = 'error'",
  }[mode];
  if (!trigger) throw new Error('Unknown crash mode');
  db.function('crash_point', () => {
    block();
    return 0;
  });
  db.exec(`CREATE TEMP TRIGGER crash_point ${trigger} BEGIN SELECT crash_point(); END`);
}

settleStrictV2OfflineMock(
  db,
  {
    rootId: 'root',
    generation: 1,
    workerPid: Number(ownerPid),
    processIdentity: 'test-process',
    handshakeNonceId: 'nonce',
  },
  { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
);
block();
