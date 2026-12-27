import Database from 'better-sqlite3';
import { existsSync, writeSync } from 'node:fs';
import { strictV2Write, prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import {
  observeStrictV2DeadOwner,
  recoverStrictV2DeadOwner,
} from '../../src/db/strict-v2-dead-owner-recovery.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const [path, role, release] = process.argv.slice(2);
if (!path || !role || !release) throw new Error('Expected database path, role and release path');

if (role === 'recovery' || role === 'recovery-retry') {
  const db = new Database(path, { fileMustExist: true, timeout: 10000 });
  prepareStrictV2Writer(db);
  const observation = observeStrictV2DeadOwner(db, 'root');
  if (!observation) throw new Error('Missing owner observation');
  writeSync(1, `observed:${observation.rootRevision}\n`);
  writeSync(1, 'attempting\n');
  let recovered = recoverStrictV2DeadOwner(db, observation);
  // A killed worker frees its lock before the system reaps its PID, so an early check may refuse.
  const deadline = Date.now() + (role === 'recovery-retry' ? 10_000 : 0);
  while (!recovered && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    recovered = recoverStrictV2DeadOwner(db, observation);
  }
  writeSync(1, `recovered:${recovered}\n`);
  db.close();
} else if (role === 'worker') {
  const { db, input } = strictV2InitialFixture(path);
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
  const { store, writes } = createStrictV2WorkerStore(
    {
      db,
      generation: 1,
      processIdentity: owner.processIdentity,
      handshakeNonceId: owner.handshakeId,
    },
    {
      engineRevision: 'strict-worker-v1',
      pricingVersion: 'token-v1',
      credentialScope: 'account:1',
    },
    owner,
  );
  db.function('test_dispatch_barrier', () => {
    writeSync(1, 'dispatch-uncommitted\n');
    while (!existsSync(release)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    return 0;
  });
  db.exec(`CREATE TEMP TRIGGER test_dispatch_barrier
    AFTER INSERT ON main.strict_v2_call_receipts WHEN NEW.phase = 'dispatch'
    BEGIN SELECT test_dispatch_barrier(); END`);

  await runStrictWorker({
    owner,
    lease: { rootId: 'root', epoch: 1 },
    store,
    writes,
    trusted: {
      validate: () => true,
      bind: () => ({
        callOnce: async () => {
          writeSync(1, 'provider-entered\n');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
          throw new Error('Provider unexpectedly unblocked');
        },
        drain: async () => {},
      }),
    },
  });
  throw new Error('Worker returned before the test finished');
} else {
  throw new Error(`Unknown role: ${role}`);
}
