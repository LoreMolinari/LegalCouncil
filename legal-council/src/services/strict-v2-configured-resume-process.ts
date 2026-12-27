import { isAbsolute } from 'node:path';
import { openStrictV2Worker, prepareStrictV2Writer } from '../db/strict-v2-connection.js';
import type { StrictV2Decision } from '../db/strict-v2-decisions.js';
import {
  acknowledgeStrictV2Startup,
  createStrictV2ControlGate,
  receiveStrictV2StartupMessage,
  sendStrictV2Ready,
} from './strict-v2-child-ipc.js';
import { runStrictV2HandshakenConfiguredResumeChild } from './strict-v2-configured-resume-child.js';

type Startup = {
  databasePath: string;
  approval: StrictV2Decision['approval'];
  generation: number;
  credentialScope: string;
  inputBound: { tokensPerByte: number; framingTokens: number };
  startupIntentNonce?: string;
};

async function receiveStartup(): Promise<Startup> {
  const message = await receiveStrictV2StartupMessage();
  if (
    !message ||
    typeof message !== 'object' ||
    !('databasePath' in message) ||
    typeof message.databasePath !== 'string' ||
    !isAbsolute(message.databasePath) ||
    !('approval' in message) ||
    !('generation' in message) ||
    !('credentialScope' in message) ||
    typeof message.credentialScope !== 'string' ||
    !('inputBound' in message)
  )
    throw new Error('Strict v2 configured resume startup rejected');
  return message as Startup;
}

async function main(): Promise<void> {
  if (!process.connected || typeof process.send !== 'function')
    throw new Error('Strict v2 parent channel unavailable');
  const message = await receiveStartup();
  const db = openStrictV2Worker(message.databasePath);
  const abort = new AbortController();
  const transportAbort = new AbortController();
  const gate = createStrictV2ControlGate(abort, transportAbort);
  try {
    prepareStrictV2Writer(db);
    const run = runStrictV2HandshakenConfiguredResumeChild(
      db,
      message.approval,
      message.generation,
      message.credentialScope,
      message.inputBound,
      abort.signal,
      gate.decision,
      acknowledgeStrictV2Startup,
      message.startupIntentNonce,
      transportAbort.signal,
    );
    try {
      const [result] = await Promise.all([run, sendStrictV2Ready('handshake-ready')]);
      if (!['completed', 'stopped', 'stopped_at_cap', 'interrupted'].includes(result.status))
        process.exitCode = 1;
    } catch (error) {
      abort.abort();
      transportAbort.abort();
      if (process.connected) process.disconnect();
      await run.catch(() => undefined);
      throw error;
    }
  } finally {
    gate.close();
    db.close();
    if (process.connected) process.disconnect();
  }
}

void main().catch(() => {
  process.exitCode = 1;
  if (process.connected) process.disconnect();
});
