import { isAbsolute } from 'node:path';
import { openStrictV2Worker, prepareStrictV2Writer } from '../db/strict-v2-connection.js';
import { receiveStrictV2StartupMessage, sendStrictV2Ready } from './strict-v2-child-ipc.js';
import {
  runExperimentalGenerationPricedPrespawnConfiguredResumeChild,
  runStrictV2PrespawnConfiguredResumeChild,
} from './strict-v2-configured-prespawn-child.js';

type Startup = {
  databasePath: string;
  rootId: string;
  generation: number;
  credentialScope: string;
  inputBound: { tokensPerByte: number; framingTokens: number };
};

async function receiveStartup(): Promise<Startup> {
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
    Number(message.generation) < 2 ||
    !('credentialScope' in message) ||
    typeof message.credentialScope !== 'string' ||
    !('inputBound' in message)
  )
    throw new Error('Startup rejected');
  return message as Startup;
}

async function main(): Promise<void> {
  if (process.argv.length > 3 || (process.argv.length === 3 && process.argv[2] !== '--priced'))
    throw new Error('Invalid worker mode');
  const run =
    process.argv[2] === '--priced'
      ? runExperimentalGenerationPricedPrespawnConfiguredResumeChild
      : runStrictV2PrespawnConfiguredResumeChild;
  const abort = new AbortController();
  const onDisconnect = () => abort.abort();
  process.once('disconnect', onDisconnect);
  try {
    const startup = await receiveStartup();
    const db = openStrictV2Worker(startup.databasePath);
    try {
      prepareStrictV2Writer(db);
      await sendStrictV2Ready('handshake-ready');
      const result = await run(
        db,
        startup,
        startup.credentialScope,
        startup.inputBound,
        abort.signal,
      );
      if (!['completed', 'stopped', 'stopped_at_cap', 'interrupted'].includes(result.status))
        process.exitCode = 1;
    } finally {
      db.close();
    }
  } finally {
    process.off('disconnect', onDisconnect);
  }
}

void main()
  .catch(() => {
    process.exitCode = 1;
  })
  .finally(() => {
    if (process.connected) process.disconnect();
  });
