import Database from 'better-sqlite3';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { strictV2Write, prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { runStrictV2OwnedConfiguredLifecycle } from '../../src/services/strict-v2-owned-configured-lifecycle.js';
import { acquireStrictV2OwnedHandoff } from '../../src/services/strict-v2-owned-handoff.js';
import {
  strictV2AcknowledgementMessage,
  strictV2ReadyMessage,
} from '../../src/services/strict-v2-startup-protocol.js';
import type { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

type Input = ReturnType<typeof strictV2InitialFixture>['input'];
const [databasePath] = process.argv.slice(2);
if (!databasePath || !process.send) throw new Error('Missing test child context');

function send(message: object): Promise<void> {
  return new Promise((resolve, reject) => {
    process.send!(message, (error) => (error ? reject(error) : resolve()));
  });
}

const startup = new Promise<{
  configured: { snapshot: Input['snapshot']; checkpoints: Input['checkpoints'] };
}>((resolve) => process.once('message', (message) => resolve(message as never)));
await send(strictV2ReadyMessage('startup-ready', process.pid));
const { configured } = await startup;
const db = new Database(databasePath);
prepareStrictV2Writer(db);
const abort = new AbortController();
const control = new Promise<void>((resolve, reject) => {
  process.on('message', (message: unknown) => {
    if (!message || typeof message !== 'object' || !('kind' in message)) return;
    if (message.kind === 'start') resolve();
    if (message.kind === 'stop') {
      abort.abort();
      resolve();
    }
  });
  process.once('disconnect', () => reject(new Error('Parent disconnected')));
});
const handoffPromise = acquireStrictV2OwnedHandoff(db, {
  rootId: configured.snapshot.run.root.id,
  generation: 1,
});
await send(strictV2ReadyMessage('handshake-ready', process.pid));
const handoff = await handoffPromise;
await control;
const owner = {
  pid: handoff.evidence.pid,
  processIdentity: handoff.evidence.processIdentity,
  handshakeId: handoff.evidence.handshakeId,
};
const child = {
  rootId: handoff.evidence.rootId,
  handoff,
  owner,
  reserve() {
    strictV2Write(db, () => {
      db.prepare('UPDATE runs SET owner_pid = ? WHERE id = ?').run(owner.pid, child.rootId);
      createStrictV2InitialHistory(db, {
        snapshot: configured.snapshot,
        checkpoints: configured.checkpoints,
        workerPid: owner.pid,
        processIdentity: owner.processIdentity,
        handshakeNonceId: owner.handshakeId,
        operationId: 'launch',
        createdAt: new Date().toISOString(),
      });
    });
  },
};
const result = await runStrictV2OwnedConfiguredLifecycle(
  db,
  child,
  configured.snapshot.run.provider.credentialScope,
  { tokensPerByte: 1, framingTokens: 100 },
  abort.signal,
  () => send(strictV2AcknowledgementMessage(handoff.evidence, { status: 'accepted' })),
);
db.close();
if (process.connected) process.disconnect();
if (!['completed', 'stopped', 'stopped_at_cap', 'interrupted'].includes(result.status))
  process.exitCode = 1;
