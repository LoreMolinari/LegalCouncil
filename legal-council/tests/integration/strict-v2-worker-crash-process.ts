import { writeSync } from 'node:fs';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import type { StrictWorkerWrites } from '../../src/types/strict-worker-contract.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const [path, mode] = process.argv.slice(2);
if (!path || !mode) throw new Error('Expected database path and crash mode');
const [timing, operation] = mode.split(':');
if (!['inside', 'after'].includes(timing)) throw new Error(`Invalid timing: ${timing}`);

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

function block(point: string): void {
  writeSync(1, `${point}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

const operations: Record<string, keyof StrictWorkerWrites> = {
  dispatch: 'dispatchActor',
  success: 'actorSucceeded',
  failure: 'actorFailed',
  checkpoint: 'checkpointTurn',
  finish: 'finishChild',
};
const method = operations[operation];
if (!method) throw new Error(`Invalid operation: ${operation}`);

if (timing === 'inside') {
  db.function('test_crash_point', () => {
    block(mode);
    return 0;
  });
  const trigger = {
    dispatch: "AFTER INSERT ON main.strict_v2_call_receipts WHEN NEW.phase = 'dispatch'",
    success: 'AFTER INSERT ON main.transcripts',
    failure: "AFTER INSERT ON main.strict_v2_call_receipts WHEN NEW.phase = 'failure'",
    checkpoint: "AFTER INSERT ON main.strict_v2_operation_receipts WHEN NEW.kind = 'checkpoint'",
    finish: "AFTER INSERT ON main.strict_v2_operation_receipts WHEN NEW.kind = 'finish'",
  }[operation];
  db.exec(`CREATE TEMP TRIGGER test_crash ${trigger} BEGIN SELECT test_crash_point(); END`);
}

const wrapped: StrictWorkerWrites = {
  ...writes,
  dispatchActor: (...args) => {
    const result = writes.dispatchActor(...args);
    if (timing === 'after' && method === 'dispatchActor') block(mode);
    return result;
  },
  actorSucceeded: (...args) => {
    const result = writes.actorSucceeded(...args);
    if (timing === 'after' && method === 'actorSucceeded') block(mode);
    return result;
  },
  actorFailed: (...args) => {
    const result = writes.actorFailed(...args);
    if (timing === 'after' && method === 'actorFailed') block(mode);
    return result;
  },
  checkpointTurn: (...args) => {
    const result = writes.checkpointTurn(...args);
    if (timing === 'after' && method === 'checkpointTurn') block(mode);
    return result;
  },
  finishChild: (...args) => {
    const result = writes.finishChild(...args);
    if (timing === 'after' && method === 'finishChild') block(mode);
    return result;
  },
};

const result = await runStrictWorker({
  owner,
  lease: { rootId: 'root', epoch: 1 },
  store,
  writes: wrapped,
  trusted: {
    validate: () => true,
    bind: () => ({
      callOnce: async () => {
        writeSync(1, 'provider-called\n');
        if (operation === 'failure')
          throw Object.assign(new Error('provider failed'), { costUsd: 0.000001 });
        return {
          content: 'answer',
          isAiGenerated: true,
          tokens: { input: 1, output: 0, total: 1, source: 'provider' },
          costUsd: 0.000001,
          costComplete: true,
        };
      },
      drain: async () => {},
    }),
  },
});
throw new Error(`Worker returned before crash point: ${JSON.stringify(result)}`);
