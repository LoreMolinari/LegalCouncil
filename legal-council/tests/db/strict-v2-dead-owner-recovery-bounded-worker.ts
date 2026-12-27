import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { advanceTurn, createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { strictV2InitialFixture } from './strict-v2-accepted-fixture.js';

const [path, kind] = process.argv.slice(2);
if (!path || (kind !== 'direct' && kind !== 'proxy')) throw new Error('Invalid worker arguments');
const { db, input } = strictV2InitialFixture(path);
db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid);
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
const common = { bodySha256: 'a'.repeat(64), requestBytes: 123 };
const bound =
  kind === 'direct'
    ? { ...common, version: 'strict-dispatch-bound-v1' as const, costUpperBoundUsd: 0.1 }
    : {
        ...common,
        version: 'strict-dispatch-proxy-estimate-v1' as const,
        proxyCostEstimateUsd: 0.1,
      };
writes.dispatchActor(owner, write(2), 0, 'call', bound);
process.stdout.write('ready\n');
setInterval(() => {}, 1000);
