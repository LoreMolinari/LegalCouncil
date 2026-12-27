// Test-only crash injection: kill the real writer after SQL writes but before commit.
import { once } from 'node:events';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import type { MachineCheckpoint, OpenTurn } from '../../src/types/run-store.js';

await once(process.stdin, 'data');
const db = new Database(process.argv[2]);
prepareStrictV2Writer(db);
const writes = strictV2WorkerWrites({
  db,
  generation: 1,
  processIdentity: 'test-process',
  handshakeNonceId: 'test-nonce',
});
const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'test-nonce' };
const write = (revision: number) => ({
  lease: { rootId: 'root', epoch: 1 },
  childId: 'child',
  expectedRevision: revision,
});
const machine: MachineCheckpoint = {
  position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
  status: 'running',
  turnResults: {},
  phaseSummary: [],
  error: null,
  turnsTaken: 0,
};
const turn: OpenTurn = {
  ordinal: 1,
  phaseId: 'p',
  turn: { actor: 'a', act: 'plea', schema: '', note: '', guarantee: '' },
  roundIndex: null,
  visible: true,
  actors: [
    { actorId: 'a', progress: { state: 'pending' } },
    { actorId: 'b', progress: { state: 'pending' } },
  ],
};
writes.openTurn(owner, write(1), machine, turn);
writes.dispatchActor(owner, write(2), 0, 'call-a');
writes.actorSucceeded(
  owner,
  write(3),
  0,
  'call-a',
  { content: 'first', actType: 'written', isAiGenerated: true },
  { id: 'call-a', runId: 'child', provider: 'test', model: 'test', costUsd: 0 },
  true,
);
process.stdout.write('ready\n');
await once(process.stdin, 'data');
db.function('kill_writer', () => {
  process.kill(process.pid, 'SIGKILL');
  return 0;
});
db.exec(
  "CREATE TEMP TRIGGER crash_dispatch BEFORE INSERT ON strict_v2_call_receipts WHEN NEW.call_id = 'call-b' BEGIN SELECT kill_writer(); END",
);
writes.dispatchActor(owner, write(4), 1, 'call-b');
