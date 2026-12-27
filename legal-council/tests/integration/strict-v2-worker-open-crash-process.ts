import { writeSync } from 'node:fs';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const [path, timing] = process.argv.slice(2);
if (!path || !['inside', 'after'].includes(timing)) throw new Error('Invalid crash point');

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

function block(): void {
  writeSync(1, `${timing}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

if (timing === 'inside') {
  db.function('test_open_crash', () => {
    block();
    return 0;
  });
  db.exec(`CREATE TEMP TRIGGER test_open_crash
    AFTER INSERT ON main.strict_v2_operation_receipts WHEN NEW.kind = 'open'
    BEGIN SELECT test_open_crash(); END`);
}

const result = await runStrictWorker({
  owner,
  lease: { rootId: 'root', epoch: 1 },
  store,
  writes: {
    ...writes,
    openTurn: (...args) => {
      const checkpoint = writes.openTurn(...args);
      if (timing === 'after') block();
      return checkpoint;
    },
  },
  trusted: {
    validate: () => true,
    bind: () => ({
      callOnce: async () => {
        writeSync(1, 'provider-called\n');
        throw new Error('Provider must not be called');
      },
      drain: async () => {},
    }),
  },
});
throw new Error(`Worker returned before crash point: ${JSON.stringify(result)}`);
