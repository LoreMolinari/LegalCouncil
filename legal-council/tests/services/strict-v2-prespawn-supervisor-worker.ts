import Database from 'better-sqlite3';
import { answerStrictV2Parent } from '../../src/services/strict-v2-handshake.js';
import { receiveStrictV2PrespawnCapability } from '../../src/services/strict-v2-prespawn-ipc.js';
import { strictV2ReadyMessage } from '../../src/services/strict-v2-startup-protocol.js';

const mode = process.argv[2];
const send = (message: object) =>
  new Promise<void>((resolve, reject) => {
    process.send!(message, (error) => (error ? reject(error) : resolve()));
  });

async function main(): Promise<void> {
  const startup = new Promise<unknown>((resolve) => process.once('message', resolve));
  await send(strictV2ReadyMessage('startup-ready', process.pid));
  const input = await startup;
  if (
    !input ||
    typeof input !== 'object' ||
    !('databasePath' in input) ||
    typeof input.databasePath !== 'string' ||
    !('rootId' in input) ||
    typeof input.rootId !== 'string' ||
    !('generation' in input) ||
    typeof input.generation !== 'number'
  )
    throw new Error('Invalid startup');
  const binding = { rootId: input.rootId, generation: input.generation };
  await send(strictV2ReadyMessage('handshake-ready', process.pid));
  const evidence = await answerStrictV2Parent(binding);
  await receiveStrictV2PrespawnCapability(binding);
  if (mode === 'exit-before-bound') return;
  const db = new Database(input.databasePath);
  try {
    if (mode !== 'missing-binding') {
      db.prepare(
        'UPDATE strict_v2_attempts SET worker_pid = ?, process_identity = ?, state = ? WHERE root_id = ?',
      ).run(
        process.pid,
        mode === 'wrong-db-identity' ? 'incorrect' : evidence.processIdentity,
        'active',
        input.rootId,
      );
      db.prepare('INSERT INTO strict_v2_spawn_capability_bindings VALUES (?, ?, ?, ?)').run(
        input.rootId,
        input.generation,
        process.pid,
        evidence.processIdentity,
      );
    }
  } finally {
    db.close();
  }
  if (mode === 'duplicate-offer' || mode === 'duplicate-ack') {
    await send({
      protocol: 'legal-council-strict-v2-prespawn-capability-1',
      kind: mode === 'duplicate-offer' ? 'offer' : 'ack',
      ...binding,
      pid: process.pid,
      nonce: 'ab'.repeat(32),
    });
  }
  const start = new Promise<unknown>((resolve) => process.once('message', resolve));
  await send({
    protocol: 'legal-council-strict-v2-prespawn-bound-1',
    kind: 'bound',
    ...evidence,
    handshakeId: mode === 'wrong-ack' ? 'incorrect' : evidence.handshakeId,
  });
  if (mode === 'duplicate-bound')
    await send({
      protocol: 'legal-council-strict-v2-prespawn-bound-1',
      kind: 'bound',
      ...evidence,
    });
  const message = await start;
  if (
    !message ||
    typeof message !== 'object' ||
    !('protocol' in message) ||
    message.protocol !== 'legal-council-strict-v2-prespawn-start-1' ||
    !('kind' in message) ||
    message.kind !== 'start'
  )
    throw new Error('Invalid start');
  // A pending promise alone does not keep Node alive once no message listener refs the IPC channel.
  if (mode === 'wait') await new Promise(() => setInterval(() => {}, 1000));
  await new Promise((resolve) => setTimeout(resolve, 100));
}

void main()
  .catch(() => {
    process.exitCode = 1;
  })
  .finally(() => {
    if (process.connected) process.disconnect();
  });
