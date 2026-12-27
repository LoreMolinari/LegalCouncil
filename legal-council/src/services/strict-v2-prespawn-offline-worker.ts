import { isAbsolute } from 'node:path';
import { openStrictV2Worker, prepareStrictV2Writer } from '../db/strict-v2-connection.js';
import { receiveStrictV2StartupMessage, sendStrictV2Ready } from './strict-v2-child-ipc.js';
import { runStrictV2PrespawnMockResumeChild } from './strict-v2-mock-prespawn-child.js';

async function receiveStartup(): Promise<{
  databasePath: string;
  rootId: string;
  generation: number;
}> {
  const message = await receiveStrictV2StartupMessage();
  if (
    !message ||
    typeof message !== 'object' ||
    !('databasePath' in message) ||
    typeof message.databasePath !== 'string' ||
    !isAbsolute(message.databasePath) ||
    !('rootId' in message) ||
    typeof message.rootId !== 'string' ||
    !('generation' in message) ||
    !Number.isSafeInteger(message.generation) ||
    Number(message.generation) < 2
  )
    throw new Error('Startup rejected');
  return message as { databasePath: string; rootId: string; generation: number };
}

async function main(): Promise<void> {
  const startup = await receiveStartup();
  const db = openStrictV2Worker(startup.databasePath);
  globalThis.fetch = async () => {
    throw new Error('Network unavailable');
  };
  try {
    prepareStrictV2Writer(db);
    await sendStrictV2Ready('handshake-ready');
    const result = await runStrictV2PrespawnMockResumeChild(db, startup);
    if (!['completed', 'stopped', 'stopped_at_cap', 'interrupted'].includes(result.status))
      process.exitCode = 1;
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
