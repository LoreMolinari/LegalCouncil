import { writeSync } from 'node:fs';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const path = process.argv[2];
if (!path) throw new Error('Missing database path');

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
  { engineRevision: 'strict-worker-v1', pricingVersion: 'token-v1', credentialScope: 'account:1' },
  owner,
);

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
throw new Error('Worker returned before the crash');
