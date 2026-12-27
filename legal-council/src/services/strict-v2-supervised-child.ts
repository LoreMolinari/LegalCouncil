import type Database from 'better-sqlite3';
import { isAbsolute } from 'node:path';
import { openStrictV2Worker, prepareStrictV2Writer } from '../db/strict-v2-connection.js';
import type { prepareStrictV2MockLaunch } from './strict-v2-launch-preparation.js';
import { prepareStrictV2OwnedMockBootstrap } from './strict-v2-owned-mock-bootstrap.js';
import { runStrictV2OwnedMockLifecycle } from './strict-v2-owned-mock-lifecycle.js';
import type { prepareStrictV2ConfiguredLaunch } from './strict-v2-configured-preparation.js';
import { prepareStrictV2OwnedConfiguredBootstrap } from './strict-v2-owned-configured-bootstrap.js';
import { runStrictV2OwnedConfiguredLifecycle } from './strict-v2-owned-configured-lifecycle.js';
import {
  acknowledgeStrictV2Startup,
  createStrictV2ControlGate,
  receiveStrictV2StartupMessage,
  sendStrictV2Ready,
} from './strict-v2-child-ipc.js';
import { ServiceError } from './errors.js';

type PreparedLaunch = ReturnType<typeof prepareStrictV2MockLaunch>;
type PreparedConfiguredLaunch = Awaited<ReturnType<typeof prepareStrictV2ConfiguredLaunch>>;
type InputBound = Readonly<{ tokensPerByte: number; framingTokens: number }>;

type Startup = { databasePath: string } & (
  { prepared: PreparedLaunch } | { configured: PreparedConfiguredLaunch; inputBound: InputBound }
);

async function receiveStartup(): Promise<Startup> {
  const message = await receiveStrictV2StartupMessage();
  if (
    !message ||
    typeof message !== 'object' ||
    !('databasePath' in message) ||
    typeof message.databasePath !== 'string' ||
    !isAbsolute(message.databasePath) ||
    (!('prepared' in message) && !('configured' in message))
  )
    throw new Error('Strict v2 startup message rejected');
  return message as Startup;
}

async function runChild(
  db: Database.Database,
  prepared: PreparedLaunch,
  abort: AbortController,
  decision: Promise<void>,
) {
  const child = await prepareStrictV2OwnedMockBootstrap(db, prepared);
  await decision;
  child.handoff.assertHeld();
  try {
    return await runStrictV2OwnedMockLifecycle(
      db,
      child,
      abort.signal,
      () => acknowledgeStrictV2Startup(child.handoff.evidence, 'accepted'),
      true,
    );
  } catch (error) {
    if (error instanceof ServiceError && error.code === 'budget_exceeded') {
      child.handoff.assertHeld();
      await acknowledgeStrictV2Startup(child.handoff.evidence, 'budget_exceeded');
    }
    throw error;
  }
}

async function runConfiguredChild(
  db: Database.Database,
  prepared: PreparedConfiguredLaunch,
  inputBound: InputBound,
  abort: AbortController,
  transportAbort: AbortController,
  decision: Promise<void>,
) {
  if (
    !inputBound ||
    !Number.isSafeInteger(inputBound.tokensPerByte) ||
    inputBound.tokensPerByte < 1 ||
    !Number.isSafeInteger(inputBound.framingTokens) ||
    inputBound.framingTokens < 0
  )
    throw new Error('Strict v2 configured input bound rejected');
  const child = await prepareStrictV2OwnedConfiguredBootstrap(db, prepared);
  await decision;
  child.handoff.assertHeld();
  try {
    return await runStrictV2OwnedConfiguredLifecycle(
      db,
      child,
      prepared.snapshot.run.provider.credentialScope,
      inputBound,
      transportAbort.signal,
      () => acknowledgeStrictV2Startup(child.handoff.evidence, 'accepted'),
      () => abort.signal.aborted,
    );
  } catch (error) {
    if (error instanceof ServiceError && error.code === 'budget_exceeded') {
      child.handoff.assertHeld();
      await acknowledgeStrictV2Startup(child.handoff.evidence, 'budget_exceeded');
    }
    throw error;
  }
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
    const run =
      'prepared' in message
        ? runChild(db, message.prepared, abort, gate.decision)
        : runConfiguredChild(
            db,
            message.configured,
            message.inputBound,
            abort,
            transportAbort,
            gate.decision,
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
