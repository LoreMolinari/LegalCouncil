import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { runStrictV2PrespawnMockResumeChild } from '../../src/services/strict-v2-mock-prespawn-child.js';
import { strictV2ReadyMessage } from '../../src/services/strict-v2-startup-protocol.js';

const send = (message: object) =>
  new Promise<void>((resolve, reject) => {
    process.send!(message, (error) => (error ? reject(error) : resolve()));
  });

async function main() {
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
  const db = new Database(input.databasePath, { fileMustExist: true });
  prepareStrictV2Writer(db);
  globalThis.fetch = async () => {
    throw new Error('Network forbidden');
  };
  try {
    await send(strictV2ReadyMessage('handshake-ready', process.pid));
    const result = await runStrictV2PrespawnMockResumeChild(db, {
      rootId: input.rootId,
      generation: input.generation,
    });
    if (result.status !== 'completed') process.exitCode = 1;
  } finally {
    db.close();
  }
}

void main()
  .catch(() => {
    process.exitCode = 1;
  })
  .finally(() => {
    if (process.connected) process.disconnect();
  });
