import { writeSync } from 'node:fs';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import {
  advanceTurn,
  completeTurn,
  createMachineState,
  turnKey,
} from '../../src/engine/state-machine.js';
import { strictSentenza } from '../../src/engine/strict-worker-sentenza.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const [path, mode] = process.argv.slice(2);
if (!path || !mode) throw new Error('Expected database path and crash mode');

const { db, input } = strictV2InitialFixture(path);
db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid);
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

function block(): void {
  writeSync(1, `${mode}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

function installCrashTrigger(table: string, condition = '1'): void {
  db.function('crash_point', () => {
    block();
    return 0;
  });
  db.exec(
    `CREATE TEMP TRIGGER crash_point AFTER INSERT ON main.${table} WHEN ${condition} BEGIN SELECT crash_point(); END`,
  );
}

if (mode === 'inside-drain' || mode === 'drain') {
  if (mode === 'inside-drain') {
    db.function('crash_point', () => {
      block();
      return 0;
    });
    db.exec(`CREATE TEMP TRIGGER crash_point AFTER UPDATE OF state ON main.strict_v2_attempts
      WHEN NEW.state = 'draining' BEGIN SELECT crash_point(); END`);
  }
  publishStrictV2Drain(db, {
    rootId: 'root',
    generation: 1,
    workerPid: process.pid,
    processIdentity: 'test-process',
    handshakeNonceId: 'nonce',
    transportDrained: true,
  });
  block();
}

if (mode === 'inside-dispatch') {
  installCrashTrigger('strict_v2_call_receipts', "NEW.phase = 'dispatch'");
}
writes.dispatchActor(owner, write(2), 0, 'call');
if (mode === 'dispatch' || mode === 'inside-dispatch') block();

const cost = {
  id: 'call',
  runId: 'child',
  provider: 'openai',
  model: 'm',
  costUsd: 0.000001,
  inputTokens: 1,
  outputTokens: 0,
};
if (mode === 'inside-success') installCrashTrigger('transcripts');
if (mode === 'inside-failure') installCrashTrigger('cost_events');
if (
  [
    'success',
    'inside-success',
    'checkpoint',
    'inside-checkpoint',
    'finish',
    'inside-finish',
  ].includes(mode)
) {
  writes.actorSucceeded(
    owner,
    write(3),
    0,
    'call',
    { content: 'answer', actType: 'written', isAiGenerated: true },
    cost,
    true,
  );
} else if (mode === 'failure' || mode === 'inside-failure') {
  writes.actorFailed(owner, write(3), 0, 'call', 'provider failed', cost);
} else {
  throw new Error(`Unknown mode: ${mode}`);
}
if (mode === 'success' || mode === 'failure') block();

completeTurn(
  machine,
  turn.phase.id,
  turnKey(turn.turn.act, turn.roundIndex ?? undefined),
  'answer',
);
if (mode === 'inside-checkpoint') {
  installCrashTrigger('strict_v2_operation_receipts', "NEW.kind = 'checkpoint'");
}
writes.checkpointTurn(owner, write(4), save(machine, 1));
if (mode === 'checkpoint') block();

if (advanceTurn(machine) !== null) throw new Error('Unexpected turn');
const terminal = { status: 'completed' as const, sentenza: strictSentenza(machine, 'child') };
if (mode === 'inside-finish') {
  installCrashTrigger('strict_v2_operation_receipts', "NEW.kind = 'finish'");
}
writes.finishChild(owner, write(5), save(machine, 1), terminal);
if (mode === 'finish') block();
