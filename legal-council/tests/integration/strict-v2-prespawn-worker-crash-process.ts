import { openSync, writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import { acquireStrictV2PrespawnHandoff } from '../../src/services/strict-v2-prespawn-handoff.js';
import { acknowledgeStrictV2PrespawnBinding } from '../../src/services/strict-v2-prespawn-acknowledgement.js';
import { receiveStrictV2PrespawnCapability } from '../../src/services/strict-v2-prespawn-ipc.js';
import { waitStrictV2PrespawnStart } from '../../src/services/strict-v2-prespawn-start.js';
import { strictV2ReadyMessage } from '../../src/services/strict-v2-startup-protocol.js';
import type { StrictWorkerWrites } from '../../src/types/strict-worker-contract.js';

const [mode, markerPath] = process.argv.slice(2);
const [timing, operation] = mode?.split(':') ?? [];
if (!markerPath || !['inside', 'after'].includes(timing))
  throw new Error('Invalid crash arguments');

function sendReady(kind: 'startup-ready' | 'handshake-ready'): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!process.send) return reject(new Error('Parent unavailable'));
    process.send(strictV2ReadyMessage(kind, process.pid), (error) =>
      error ? reject(error) : resolve(),
    );
  });
}

function block(): void {
  writeSync(marker, `${mode}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

const marker = openSync(markerPath, 'w');
const startup = new Promise<{ databasePath: string; rootId: string; generation: number }>(
  (resolve, reject) => {
    process.once('message', (value) => resolve(value as Parameters<typeof resolve>[0]));
    process.once('disconnect', () => reject(new Error('Parent disconnected')));
  },
);
await sendReady('startup-ready');
const binding = await startup;
const db = new Database(binding.databasePath, { fileMustExist: true });
prepareStrictV2Writer(db);
await sendReady('handshake-ready');
const handoff = await acquireStrictV2PrespawnHandoff(db, binding);
const capability = await receiveStrictV2PrespawnCapability(binding);
const { handshakeNonceId } = handoff.bindPrespawn(capability);
const owner = {
  pid: process.pid,
  processIdentity: handoff.evidence.processIdentity,
  handshakeId: handshakeNonceId,
};
const gate = waitStrictV2PrespawnStart(handoff.evidence, handoff.assertHeld, 10000);
await acknowledgeStrictV2PrespawnBinding(handoff.evidence, handoff.assertHeld);
await gate.ready;
gate.assertValid();

const compatibility = {
  engineRevision: 'strict-worker-v1',
  pricingVersion: 'token-v1',
  credentialScope: 'account:1',
} as const;
const { store, writes } = createStrictV2WorkerStore(
  {
    db,
    generation: binding.generation,
    processIdentity: owner.processIdentity,
    handshakeNonceId: owner.handshakeId,
  },
  compatibility,
  owner,
);
const triggers: Record<string, string> = {
  dispatch: "AFTER INSERT ON main.strict_v2_call_receipts WHEN NEW.phase = 'dispatch'",
  success: 'AFTER INSERT ON main.transcripts',
  failure: "AFTER INSERT ON main.strict_v2_call_receipts WHEN NEW.phase = 'failure'",
  checkpoint: "AFTER INSERT ON main.strict_v2_operation_receipts WHEN NEW.kind = 'checkpoint'",
  finish: "AFTER INSERT ON main.strict_v2_operation_receipts WHEN NEW.kind = 'finish'",
};
if (!triggers[operation]) throw new Error('Invalid crash operation');
if (timing === 'inside') {
  db.function('test_crash_point', () => {
    block();
    return 0;
  });
  db.exec(
    `CREATE TEMP TRIGGER test_crash ${triggers[operation]} BEGIN SELECT test_crash_point(); END`,
  );
}
const wrapped: StrictWorkerWrites = {
  ...writes,
  dispatchActor: (...args) => {
    const result = writes.dispatchActor(...args);
    if (timing === 'after' && operation === 'dispatch') block();
    return result;
  },
  actorSucceeded: (...args) => {
    const result = writes.actorSucceeded(...args);
    if (timing === 'after' && operation === 'success') block();
    return result;
  },
  actorFailed: (...args) => {
    const result = writes.actorFailed(...args);
    if (timing === 'after' && operation === 'failure') block();
    return result;
  },
  checkpointTurn: (...args) => {
    const result = writes.checkpointTurn(...args);
    if (timing === 'after' && operation === 'checkpoint') block();
    return result;
  },
  finishChild: (...args) => {
    const result = writes.finishChild(...args);
    if (timing === 'after' && operation === 'finish') block();
    return result;
  },
};
const result = await runStrictWorker({
  owner,
  lease: { rootId: binding.rootId, epoch: binding.generation },
  store,
  writes: wrapped,
  executionScope: handoff.databaseIdentity,
  trusted: {
    validate: () => true,
    bind: () => ({
      callOnce: async () => {
        gate.assertValid();
        if (operation === 'failure')
          throw Object.assign(new Error('provider failed'), { costUsd: 0.000001 });
        return {
          content: 'second answer',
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
