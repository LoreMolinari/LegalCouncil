import Database from 'better-sqlite3';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import {
  observeStrictV2DeadOwner,
  recoverStrictV2DeadOwner,
} from '../../src/db/strict-v2-dead-owner-recovery.js';
import {
  appendStrictV2Event,
  createStrictV2InitialHistory,
} from '../../src/db/strict-v2-journal.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { advanceTurn, createMachineState } from '../../src/engine/state-machine.js';
import { save, toMachine } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type { ChildCheckpoint } from '../../src/types/run-store.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';

const path = process.argv[2];
if (!path) throw new Error('Missing database path');
if (process.argv[3] === 'recover') {
  const db = new Database(path);
  prepareStrictV2Writer(db);
  const observed = observeStrictV2DeadOwner(db, 'root');
  if (!observed) throw new Error('Missing observation');
  process.stdout.write('ready\n');
  process.stdin.once('data', () => {
    try {
      process.stdout.write(
        `${JSON.stringify({ recovered: recoverStrictV2DeadOwner(db, observed) })}\n`,
      );
    } finally {
      db.close();
      process.stdin.destroy();
    }
  });
} else if (process.argv[3]?.startsWith('generation-2')) {
  const { db, input } = strictV2InitialFixture(path);
  input.snapshot.run.procedure.phases[0].turns.push({
    actor: 'a',
    act: 'second',
    when: 'true',
  });
  publishAcceptedActorHistory(db, input);
  const approval = {
    version: 2,
    rootId: 'root',
    requestId: 'request-2',
    previewToken: 'preview-2',
    approvedCapUsd: 2,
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
    db.prepare(`INSERT INTO strict_v2_resume_decisions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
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
        },
        createdAt: 'later',
      },
      null,
    );
  });
  if (process.argv[3] === 'generation-2-dispatch') {
    const row = db.prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints').get() as {
      checkpoint_bytes: Buffer;
    };
    const checkpoint = JSON.parse(row.checkpoint_bytes.toString()) as ChildCheckpoint;
    const machine = toMachine(input.snapshot.run, checkpoint);
    const turn = advanceTurn(machine);
    if (!turn) throw new Error('Missing second-generation turn');
    const owner = { pid: process.pid, processIdentity: 'owner-2', handshakeId: 'nonce-2' };
    const writes = strictV2WorkerWrites({
      db,
      generation: 2,
      processIdentity: 'owner-2',
      handshakeNonceId: 'nonce-2',
    });
    const write = (expectedRevision: number) => ({
      lease: { rootId: 'root', epoch: 2 },
      childId: 'child',
      expectedRevision,
    });
    writes.openTurn(
      owner,
      write(checkpoint.revision),
      save(machine, checkpoint.machine.turnsTaken + 1),
      openStrictTurn(turn, () => 2),
    );
    writes.dispatchActor(owner, write(checkpoint.revision + 1), 0, 'call-2');
  }
  process.stdout.write('ready\n');
  setInterval(() => {}, 1000);
} else {
  const { db, input } = strictV2InitialFixture(path);
  db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid);
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  if (process.argv[3] !== 'clean') {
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
    if (
      ['success', 'failure', 'failure-null', 'failure-partial', 'incomplete'].includes(
        process.argv[3],
      )
    ) {
      const cost = {
        id: 'call',
        runId: 'child',
        provider: 'openai',
        model: 'm',
        costUsd: 0.000001,
        inputTokens: 1,
        outputTokens: 0,
      };
      if (!process.argv[3].startsWith('failure'))
        writes.actorSucceeded(
          owner,
          write(3),
          0,
          'call',
          { content: 'answer', actType: 'written', isAiGenerated: true },
          process.argv[3] === 'incomplete' ? null : cost,
          process.argv[3] !== 'incomplete',
        );
      else
        writes.actorFailed(
          owner,
          write(3),
          0,
          'call',
          'provider failed',
          process.argv[3] === 'failure-null'
            ? null
            : process.argv[3] === 'failure-partial'
              ? { id: 'call', runId: 'child', provider: 'openai', model: 'm', costUsd: 0.1 }
              : cost,
        );
    }
  }
  process.stdout.write('ready\n');
  setInterval(() => {}, 1000);
}
