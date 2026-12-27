import type { ChildProcess } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isMainThread } from 'node:worker_threads';
import type Database from 'better-sqlite3';
import { verifyStrictV2PrespawnObservedBinding } from '../db/strict-v2-prespawn-observed-binding.js';
import { sendStrictV2PrespawnCapability } from './strict-v2-prespawn-ipc.js';
import { sendStrictV2PrespawnStart } from './strict-v2-prespawn-start.js';
import { createStrictV2PrespawnStop } from './strict-v2-prespawn-stop.js';
import {
  checkStrictV2PrespawnConfiguredInput,
  settleStrictV2PrespawnConfigured,
  finishStrictV2PrespawnConfigured,
  type ConfiguredOutcome,
} from './strict-v2-prespawn-configured-settlement.js';
import { transferStrictV2PrespawnMessage } from './strict-v2-prespawn-observer.js';
import { spawnStrictV2PrespawnProcess } from './strict-v2-prespawn-process.js';
import { prepareStrictV2Prespawn } from './strict-v2-prespawn-not-started.js';
import { startStrictV2Child } from './strict-v2-startup-protocol.js';
import {
  claimStrictV2SupervisedRoot,
  validStrictV2ExitBinding,
} from './strict-v2-supervised-roots.js';

type Evidence = Awaited<ReturnType<typeof startStrictV2Child>>;
type Binding = { rootId: string; generation: number };
type Exit = { code: number | null; signal: NodeJS.Signals | null };
type ControlState = { failed: boolean; exited: boolean; stopRequested: boolean; ready: boolean };

const boundProtocol = 'legal-council-strict-v2-prespawn-bound-1';

function matchesBound(value: unknown, evidence: Evidence, child: ChildProcess): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const message = value as Record<string, unknown>;
  return (
    message.protocol === boundProtocol &&
    message.kind === 'bound' &&
    message.rootId === evidence.rootId &&
    message.generation === evidence.generation &&
    message.pid === evidence.pid &&
    message.processIdentity === evidence.processIdentity &&
    message.handshakeId === evidence.handshakeId &&
    child.connected &&
    child.exitCode === null &&
    child.signalCode === null
  );
}

function waitForBound(
  child: ChildProcess,
  evidence: Evidence,
  timeoutMs: number,
  onViolation: () => void,
): { result: Promise<void>; assertValid(): void; close(): void } {
  let invalid: Error | undefined;
  let observed = false;
  let close!: () => void;
  const result = new Promise<void>((resolve, reject) => {
    const fail = (error: Error) => {
      invalid ??= error;
      reject(error);
      onViolation();
    };
    const onMessage = boundMessageHandler(
      child,
      evidence,
      () => {
        observed = true;
        clearTimeout(timer);
        resolve();
      },
      fail,
    );
    const onDisconnect = () => {
      if (!observed) fail(new Error('Strict v2 bound acknowledgement disconnected'));
    };
    const onClose = () => {
      if (!observed) fail(new Error('Strict v2 bound acknowledgement child exited'));
      close();
    };
    const onError = () => fail(new Error('Strict v2 bound acknowledgement channel failed'));
    const timer = setTimeout(
      () => fail(new Error('Strict v2 bound acknowledgement timed out')),
      timeoutMs,
    );
    child.on('message', onMessage);
    child.once('disconnect', onDisconnect);
    child.once('close', onClose);
    child.once('error', onError);
    close = () => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('disconnect', onDisconnect);
      child.off('close', onClose);
      child.off('error', onError);
    };
  });
  void result.catch(() => undefined);
  return {
    result,
    assertValid() {
      if (invalid) throw invalid;
      if (!observed) throw new Error('Strict v2 bound acknowledgement unavailable');
    },
    close: () => close(),
  };
}

function boundMessageHandler(
  child: ChildProcess,
  evidence: Evidence,
  accept: () => void,
  reject: (error: Error) => void,
): (value: unknown) => void {
  let transferPhase: 'offer' | 'ack' | 'bound' | 'observed' = 'offer';
  return (value) => {
    if (transferPhase === 'observed') {
      reject(new Error('Strict v2 bound acknowledgement rejected'));
      return;
    }
    const next = transferStrictV2PrespawnMessage(value, evidence, transferPhase);
    if (next) {
      transferPhase = next;
      return;
    }
    if (transferPhase === 'bound' && matchesBound(value, evidence, child)) {
      transferPhase = 'observed';
      accept();
    } else reject(new Error('Strict v2 bound acknowledgement rejected'));
  };
}

function validateControl(
  db: Database.Database,
  binding: Binding,
  capability: string,
  command: string,
  args: readonly string[],
  timeoutMs: number,
): string {
  if (
    !isMainThread ||
    !validStrictV2ExitBinding(binding) ||
    binding.generation < 2 ||
    !/^[a-f0-9]{64}$/.test(capability) ||
    typeof command !== 'string' ||
    !command ||
    !Array.isArray(args) ||
    !args.every((arg) => typeof arg === 'string') ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 60_000 ||
    !db.open ||
    db.inTransaction ||
    !db.name ||
    db.name === ':memory:'
  )
    throw new Error('Strict v2 pre-spawn control unavailable');
  const databasePath = realpathSync(db.name);
  const file = statSync(databasePath);
  if (!file.isFile() || file.nlink !== 1)
    throw new Error('Strict v2 pre-spawn control requires a uniquely linked database');
  return databasePath;
}

function observeControlledExit(
  child: ChildProcess,
  state: ControlState,
  release: () => void,
  onExit?: (exit: Exit | null) => void,
): Promise<Exit | null> {
  return new Promise((resolve) => {
    child.on('error', () => {
      state.failed = true;
      if (child.pid === undefined) {
        release();
        onExit?.(null);
        resolve(null);
      }
    });
    child.once('exit', () => {
      state.exited = true;
    });
    child.once('close', (code, signal) => {
      release();
      const exit = { code, signal };
      onExit?.(exit);
      resolve(exit);
    });
  });
}

function stopControlledChild(
  child: ChildProcess,
  state: { failed: boolean; exited: boolean; stopRequested: boolean },
): void {
  state.stopRequested = true;
  try {
    if (!state.exited) child.kill('SIGKILL');
    else if (child.connected) child.disconnect();
  } catch {
    state.failed = true;
  }
}

function cleanControlledExit(exit: Exit | null, state: ControlState): boolean {
  return !!(exit && exit.code === 0 && exit.signal === null && state.ready && !state.failed);
}

async function startBoundControl(
  db: Database.Database,
  child: ChildProcess,
  state: ControlState,
  evidence: Evidence,
  capability: string,
  timeoutMs: number,
  kill: () => void,
): Promise<void> {
  const bound = waitForBound(child, evidence, timeoutMs, () => {
    state.failed = true;
    kill();
  });
  try {
    await sendStrictV2PrespawnCapability(child, evidence, capability, timeoutMs);
    await bound.result;
    bound.assertValid();
    if (state.failed || state.exited || state.stopRequested)
      throw new Error('Strict v2 pre-spawn control unavailable');
    verifyStrictV2PrespawnObservedBinding(db, evidence);
    await sendStrictV2PrespawnStart(child, evidence);
    bound.assertValid();
    if (state.failed || state.exited || state.stopRequested)
      throw new Error('Strict v2 pre-spawn control unavailable');
  } catch (error) {
    bound.close();
    throw error;
  }
}

export function superviseStrictV2PrespawnInternalControl(
  db: Database.Database,
  binding: Binding,
  capability: string,
  command: string,
  args: readonly string[],
  timeoutMs: number,
  onExit?: (exit: Exit | null, state: ControlState) => void,
  startup: object = {},
  environment?: NodeJS.ProcessEnv,
  graceful = false,
): {
  ready: Promise<Evidence>;
  exited: Promise<Exit | null>;
  stop(): void;
} {
  const { databasePath, expected, release } = prepareStrictV2Prespawn(() => {
    const databasePath = validateControl(db, binding, capability, command, args, timeoutMs);
    const expected = { rootId: binding.rootId, generation: binding.generation };
    const release = claimStrictV2SupervisedRoot(expected.rootId);
    return { databasePath, expected, release };
  });
  const child = spawnStrictV2PrespawnProcess(command, args, release, environment);
  const state = { failed: false, exited: false, stopRequested: false, ready: false };
  const exited = observeControlledExit(child, state, release, (exit) => onExit?.(exit, state));
  const kill = () => stopControlledChild(child, state);
  const stopper = createStrictV2PrespawnStop(child, state, timeoutMs, kill, graceful);
  const stop = stopper.stop;
  void exited.then(stopper.close);
  const ready = (async () => {
    try {
      const evidence = await startStrictV2Child(
        child,
        state,
        { ...startup, databasePath, ...expected },
        expected,
        timeoutMs,
      );
      await startBoundControl(db, child, state, evidence, capability, timeoutMs, kill);
      stopper.bind(evidence);
      state.ready = true;
      return evidence;
    } catch (error) {
      kill();
      throw error;
    }
  })();
  void ready.catch(() => undefined);
  return Object.freeze({ ready, exited, stop });
}

export function superviseStrictV2PrespawnConfigured(
  db: Database.Database,
  binding: Binding,
  capability: string,
  credentialScope: string,
  inputBound: Readonly<{ tokensPerByte: number; framingTokens: number }>,
  timeoutMs = 5000,
): { ready: Promise<Evidence>; done: Promise<ConfiguredOutcome>; stop(): void } {
  const { provider, environment } = prepareStrictV2Prespawn(() =>
    checkStrictV2PrespawnConfiguredInput(db, binding, credentialScope, inputBound),
  );
  let eligible = false;
  const control = superviseStrictV2PrespawnInternalControl(
    db,
    binding,
    capability,
    process.execPath,
    [
      fileURLToPath(
        new URL('../../dist/services/strict-v2-prespawn-configured-worker.js', import.meta.url),
      ),
    ],
    timeoutMs,
    (exit, state) => {
      eligible = cleanControlledExit(exit, state);
    },
    { credentialScope, inputBound: { ...inputBound } },
    environment,
    true,
  );
  const stop = () => control.stop();
  const done = finishStrictV2PrespawnConfigured(
    control,
    stop,
    () => {
      if (!eligible) return false;
      eligible = false;
      return true;
    },
    (evidence) => settleStrictV2PrespawnConfigured(db, evidence, credentialScope, provider),
  );
  return Object.freeze({ ready: control.ready, done, stop });
}

export function superviseStrictV2PrespawnControl(
  db: Database.Database,
  binding: Binding,
  capability: string,
  command: string,
  args: readonly string[],
  timeoutMs = 5000,
) {
  return superviseStrictV2PrespawnInternalControl(
    db,
    binding,
    capability,
    command,
    args,
    timeoutMs,
  );
}

export { superviseStrictV2PrespawnOfflineMock } from './strict-v2-prespawn-offline-supervisor.js';
