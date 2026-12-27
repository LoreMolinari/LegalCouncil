import { writeSync } from 'node:fs';
import { adaptVerifiedStrictV2History } from '../../src/db/strict-v2-adapter-validated.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { validateStrictV2ActiveHistory } from '../../src/engine/strict-validator-v2.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import { runStrictV2WithLifecycleDrain } from '../../src/services/strict-v2-lifecycle-drain.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const [path, timing] = process.argv.slice(2);
if (!path || !['inside', 'after'].includes(timing)) throw new Error('Invalid arguments');

const { db, input } = strictV2InitialFixture(path);
Object.assign(input.snapshot.run.provider, {
  provider: 'mock',
  baseUrl: '',
  model: 'mock',
  credentialScope: '',
  extraBody: {},
});
input.snapshot.pricing = { version: 'token-v1', inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
input.snapshot.run.pricing = { ...input.snapshot.pricing };
strictV2Write(db, () => createStrictV2InitialHistory(db, input));

function barrier(): void {
  writeSync(1, `${timing}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

if (timing === 'inside') {
  db.function('lifecycle_drain_barrier', () => {
    barrier();
    return 0;
  });
  db.exec(`CREATE TEMP TRIGGER lifecycle_drain_barrier
    AFTER UPDATE OF state ON main.strict_v2_attempts
    WHEN NEW.state = 'drained'
    BEGIN SELECT lifecycle_drain_barrier(); END`);
}

const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
const binding = {
  engineRevision: 'strict-worker-v1',
  pricingVersion: 'token-v1',
  credentialScope: '',
} as const;
const worker = createStrictV2WorkerStore(
  {
    db,
    generation: 1,
    processIdentity: owner.processIdentity,
    handshakeNonceId: owner.handshakeId,
  },
  binding,
  owner,
);
const result = await runStrictV2WithLifecycleDrain(db, {
  ...worker,
  owner,
  lease: { rootId: 'root', epoch: 1 },
  trusted: {
    validate: () => {
      if (!validateStrictV2ActiveHistory(adaptVerifiedStrictV2History(db, 'root'), binding).ok)
        throw new Error('Strict worker history invalid');
      return true;
    },
  },
});
if (timing === 'after' && result.status === 'completed') barrier();
throw new Error(`Worker returned before crash boundary: ${JSON.stringify(result)}`);
