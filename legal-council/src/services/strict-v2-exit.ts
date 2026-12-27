import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { isMainThread } from 'node:worker_threads';
import { challengeStrictV2Child } from './strict-v2-handshake.js';
import { startStrictV2Child } from './strict-v2-startup-protocol.js';
import {
  claimStrictV2SupervisedRoot,
  validStrictV2ExitBinding,
} from './strict-v2-supervised-roots.js';

interface ExitBinding {
  rootId: string;
  generation: number;
}

interface ExitIdentity extends ExitBinding {
  workerPid: number;
  processIdentity: string;
  handshakeNonceId?: string;
}

interface ExitAuthorization {
  readonly rootId: string;
  readonly generation: number;
  readonly workerPid: number;
  readonly processIdentity: string;
  readonly handshakeNonceId?: string;
}

interface ExitSupervisor {
  readonly identity: Readonly<ExitIdentity>;
  readonly exited: Promise<ExitAuthorization | null>;
  stop(signal?: NodeJS.Signals): boolean;
}

interface HandshakenExitSupervisor {
  readonly handshake: ReturnType<typeof challengeStrictV2Child>;
  readonly exited: Promise<ExitAuthorization | null>;
  stop(signal?: NodeJS.Signals): boolean;
}

interface ExitState {
  spawned: boolean;
  failed: boolean;
  exited: boolean;
  stopRequested: boolean;
}

interface ControlState extends ExitState {
  evidence?: Awaited<ReturnType<typeof challengeStrictV2Child>>;
  gracefulStop: boolean;
  allowGracefulStop: boolean;
  pendingControl: number;
}

type ControlMessage = 'start' | 'stop';
const controlProtocol = 'legal-council-strict-v2-stop-1';
const handshakeTerminationGraceMs = 1000;
const authorizations = new WeakMap<object, Readonly<ExitIdentity>>();
const spent = new WeakSet<object>();

function validateHandshakenSpawn(
  binding: ExitBinding,
  command: string,
  args: readonly string[],
  options: SpawnOptions,
  timeoutMs: number,
): void {
  if (
    !isMainThread ||
    !validStrictV2ExitBinding(binding) ||
    typeof command !== 'string' ||
    !command ||
    !Array.isArray(args) ||
    !args.every((arg) => typeof arg === 'string') ||
    options.detached === true ||
    options.shell ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 60_000
  )
    throw new Error('Strict v2 exit supervisor unavailable');
}

/** Exit is not drain or billing proof; callers must isolate dispatch and validate evidence.
 * Proofs are ephemeral; root claims last until exit or failed spawn; signals disqualify. */
export function spawnStrictV2ExitWorker(
  binding: ExitBinding,
  command: string,
  args: readonly string[],
  options: SpawnOptions = {},
): ExitSupervisor {
  if (
    !isMainThread ||
    !validStrictV2ExitBinding(binding) ||
    typeof command !== 'string' ||
    !command ||
    !Array.isArray(args) ||
    !args.every((arg) => typeof arg === 'string') ||
    options.detached === true ||
    options.shell
  )
    throw new Error('Strict v2 exit supervisor unavailable');

  const rootId = binding.rootId;
  const generation = binding.generation;
  const release = claimStrictV2SupervisedRoot(rootId);
  let child: ChildProcess;
  try {
    child = spawn(command, [...args], {
      ...options,
      detached: false,
      shell: false,
    });
  } catch (error) {
    release();
    throw error;
  }
  const workerPid = child.pid;
  const identity = Object.freeze({
    rootId,
    generation,
    workerPid: workerPid ?? 0,
    processIdentity: randomBytes(32).toString('hex'),
  });
  const state = { spawned: false, failed: false, exited: false, stopRequested: false };
  const result = observeExit(child, identity, state, release);
  return Object.freeze({
    identity,
    exited: result,
    stop: stopChild(child, state),
  });
}

/** Gated workers receive start or stop after handshake; exit alone never settles.
 * Opt-in graceful-stop proofs require independent durable drain validation. */
export function spawnStrictV2HandshakenExitWorker(
  binding: ExitBinding,
  command: string,
  args: readonly string[],
  options: SpawnOptions = {},
  timeoutMs = 5000,
  startupMessage?: object,
  gated = false,
  allowGracefulStop = false,
): HandshakenExitSupervisor {
  validateHandshakenSpawn(binding, command, args, options, timeoutMs);
  const rootId = binding.rootId;
  const generation = binding.generation;
  const startup =
    startupMessage === undefined ? undefined : JSON.parse(JSON.stringify(startupMessage));
  const release = claimStrictV2SupervisedRoot(rootId);
  let child: ChildProcess;
  try {
    child = spawn(command, [...args], {
      ...options,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      detached: false,
      shell: false,
    });
  } catch (error) {
    release();
    throw error;
  }
  const state = createControlState(allowGracefulStop && gated && startup !== undefined);
  const observed = observeExit(
    child,
    () =>
      state.evidence && {
        rootId: state.evidence.rootId,
        generation: state.evidence.generation,
        workerPid: state.evidence.pid,
        processIdentity: state.evidence.processIdentity,
        handshakeNonceId: state.evidence.handshakeId,
      },
    state,
    release,
  );
  const handshake = observeHandshake(
    child,
    state,
    { rootId, generation },
    timeoutMs,
    startup,
    gated,
  );
  return Object.freeze({
    handshake,
    exited: observed,
    stop: stopHandshakenChild(child, state),
  });
}

function createControlState(allowGracefulStop: boolean): ControlState {
  return {
    spawned: false,
    failed: false,
    exited: false,
    stopRequested: false,
    gracefulStop: false,
    allowGracefulStop,
    pendingControl: 0,
  };
}

function sendControl(child: ChildProcess, state: ControlState, kind: ControlMessage): boolean {
  if (state.exited || !child.connected) {
    state.failed = true;
    return false;
  }
  try {
    state.pendingControl++;
    child.send({ protocol: controlProtocol, kind }, (error) => {
      state.pendingControl--;
      if (error) state.failed = true;
    });
    return true;
  } catch {
    state.failed = true;
    return false;
  }
}

function observeHandshake(
  child: ChildProcess,
  state: ControlState,
  binding: ExitBinding,
  timeoutMs: number,
  startup: object | undefined,
  gated: boolean,
): HandshakenExitSupervisor['handshake'] {
  const startupState = { failed: false, exited: false, stopRequested: false };
  child.once('exit', () => {
    startupState.exited = true;
  });
  child.on('error', () => {
    startupState.failed = true;
  });
  const handshake =
    startup === undefined
      ? challengeStrictV2Child(child, binding, timeoutMs)
      : startStrictV2Child(child, startupState, startup, binding, timeoutMs);
  return handshake.then(
    (evidence) => {
      state.evidence = evidence;
      if (gated || state.stopRequested) {
        if (!sendControl(child, state, state.stopRequested ? 'stop' : 'start'))
          return failHandshake(child, state, new Error('Strict v2 control send failed'));
      }
      return evidence;
    },
    (error: unknown) => failHandshake(child, state, error),
  );
}

function stopHandshakenChild(
  child: ChildProcess,
  state: ControlState,
): HandshakenExitSupervisor['stop'] {
  return (signal?: NodeJS.Signals) => {
    if (signal !== undefined) return stopChild(child, state)(signal);
    if (state.exited || state.failed) return false;
    if (state.stopRequested) return true;
    state.stopRequested = true;
    state.gracefulStop = true;
    if (
      state.evidence &&
      (!child.connected || child.exitCode !== null || child.signalCode !== null)
    )
      return true;
    if (state.evidence) {
      return sendControl(child, state, 'stop');
    }
    return true;
  };
}

function stopChild(child: ChildProcess, state: ExitState): (signal?: NodeJS.Signals) => boolean {
  return (signal = 'SIGTERM') => {
    if (state.exited || child.pid === undefined) return false;
    state.stopRequested = true;
    if ('gracefulStop' in state) state.gracefulStop = false;
    try {
      return child.kill(signal);
    } catch {
      state.failed = true;
      return false;
    }
  };
}

function failHandshake(child: ChildProcess, state: ExitState, error: unknown): never {
  state.failed = true;
  try {
    if (child.connected) child.disconnect();
  } catch {
    state.failed = true;
  }
  try {
    if (!state.exited) child.kill();
  } catch {
    state.failed = true;
  }
  if (child.pid !== undefined && !state.exited) {
    const escalation = setTimeout(() => {
      if (!state.exited) {
        try {
          child.kill('SIGKILL');
        } catch {
          state.failed = true;
        }
      }
    }, handshakeTerminationGraceMs);
    escalation.unref();
    child.once('exit', () => clearTimeout(escalation));
    child.once('close', () => clearTimeout(escalation));
  }
  throw error;
}

function observeExit(
  child: ChildProcess,
  identity: Readonly<ExitIdentity> | (() => Readonly<ExitIdentity> | undefined),
  state: ExitState,
  release: () => void,
): Promise<ExitAuthorization | null> {
  const result = new Promise<ExitAuthorization | null>((resolve) => {
    child.once('spawn', () => {
      state.spawned = true;
    });
    child.on('error', () => {
      state.failed = true;
      if (!state.spawned && child.pid === undefined) {
        release();
        resolve(null);
      }
    });
    child.once('exit', (code, signal) => {
      state.exited = true;
      release();
      const actual = typeof identity === 'function' ? identity() : identity;
      if (
        !state.spawned ||
        state.failed ||
        ('pendingControl' in state && state.pendingControl !== 0) ||
        (state.stopRequested &&
          !(
            'allowGracefulStop' in state &&
            state.allowGracefulStop === true &&
            'gracefulStop' in state &&
            state.gracefulStop === true
          )) ||
        code !== 0 ||
        signal !== null ||
        !actual ||
        !Number.isSafeInteger(actual.workerPid) ||
        actual.workerPid <= 0
      ) {
        resolve(null);
        return;
      }
      const authorization = Object.freeze({ ...actual });
      authorizations.set(authorization, actual);
      resolve(authorization);
    });
  });
  return result;
}

/**
 * Consume the exact in-memory authorization once, even when the binding mismatches.
 * The callback must atomically recheck this identity against the active lease and validate
 * terminal history before settling. A callback failure or ambiguity retains the reservation;
 * this function itself neither publishes a drain nor changes any reservation.
 */
export async function useStrictV2ExitAuthorization(
  authorization: unknown,
  expected: ExitIdentity,
  settle: (identity: Readonly<ExitIdentity>) => Promise<boolean>,
): Promise<boolean> {
  if (!authorization || typeof authorization !== 'object') return false;
  const identity = authorizations.get(authorization);
  if (!identity || spent.has(authorization)) return false;
  spent.add(authorization);
  try {
    if (
      !validStrictV2ExitBinding(expected) ||
      expected.rootId !== identity.rootId ||
      expected.generation !== identity.generation ||
      expected.workerPid !== identity.workerPid ||
      expected.processIdentity !== identity.processIdentity ||
      expected.handshakeNonceId !== identity.handshakeNonceId ||
      typeof settle !== 'function'
    )
      return false;
    return (await settle(identity)) === true;
  } catch {
    return false;
  }
}
