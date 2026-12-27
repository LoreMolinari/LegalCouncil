import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { isMainThread } from 'node:worker_threads';

const protocol = 'legal-council-strict-v2-prespawn-capability-1';
const claimsKey = Symbol.for('legal-council.strict-v2.prespawn-ipc.claims.v1');
const shared = globalThis as typeof globalThis & {
  [claimsKey]?: { children: WeakSet<ChildProcess>; parent: boolean };
};
const claims = (shared[claimsKey] ??= { children: new WeakSet(), parent: false });

type Binding = Readonly<{ rootId: string; generation: number }>;
type Message = Record<string, unknown>;

function validBinding(binding: Binding): boolean {
  return (
    typeof binding?.rootId === 'string' &&
    binding.rootId.length > 0 &&
    binding.rootId.length <= 512 &&
    binding.rootId.trim() === binding.rootId &&
    Number.isSafeInteger(binding.generation) &&
    binding.generation >= 2
  );
}

function validTimeout(timeoutMs: number): boolean {
  return Number.isSafeInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 60_000;
}

function token(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function matches(value: unknown, kind: string, binding: Binding, pid: number): value is Message {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const message = value as Message;
  return (
    message.protocol === protocol &&
    message.kind === kind &&
    message.rootId === binding.rootId &&
    message.generation === binding.generation &&
    message.pid === pid
  );
}

function closeChild(child: ChildProcess): void {
  try {
    if (child.connected) child.disconnect();
  } catch {
    return;
  }
}

function closeParent(): void {
  try {
    if (process.connected) process.disconnect();
  } catch {
    return;
  }
}

function sendCapabilityMessage(
  child: ChildProcess,
  message: object,
  finish: (error?: Error) => void,
  failure: string,
  sent: () => void,
): void {
  try {
    child.send(message, (error) => {
      if (error || !child.connected) finish(new Error(failure));
      else sent();
    });
  } catch {
    finish(new Error(failure));
  }
}

function sendParentMessage(
  send: NonNullable<NodeJS.Process['send']>,
  message: object,
  finish: (error?: Error, capability?: string) => void,
  failure: string,
  capability?: string,
): void {
  try {
    send(message, (error) => {
      if (error || !process.connected) finish(new Error(failure));
      else if (capability) finish(undefined, capability);
    });
  } catch {
    finish(new Error(failure));
  }
}

/**
 * Exclusively transfer a freshly admitted capability over an existing private IPC
 * channel. Start both endpoints before sending other IPC messages. Success means
 * receipt was acknowledged, not that binding or execution succeeded. Any failure
 * leaves the admission outcome unresolved; never retry this channel or capability.
 * The caller must not put the capability in argv, environment, logs or startup data.
 */
export function sendStrictV2PrespawnCapability(
  child: ChildProcess,
  binding: Binding,
  capability: string,
  timeoutMs = 5000,
): Promise<void> {
  if (
    !isMainThread ||
    !validBinding(binding) ||
    !token(capability) ||
    !validTimeout(timeoutMs) ||
    !child ||
    !Number.isSafeInteger(child.pid) ||
    !child.pid ||
    child.pid <= 0 ||
    !child.connected ||
    child.exitCode !== null ||
    child.signalCode !== null ||
    claims.children.has(child)
  )
    return Promise.reject(new Error('Strict v2 capability transfer unavailable'));
  claims.children.add(child);
  const expected = { rootId: binding.rootId, generation: binding.generation };
  const pid = child.pid;
  const nonce = randomBytes(32).toString('hex');
  return transferCapability(child, expected, capability, pid, nonce, timeoutMs);
}

function transferCapability(
  child: ChildProcess,
  expected: Binding,
  capability: string,
  pid: number,
  nonce: string,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let phase: 'offer' | 'ack' | 'acknowledged' = 'offer';
    let settled = false;
    let pendingSends = 0;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('disconnect', onDisconnect);
      child.off('exit', onExit);
      child.off('error', onError);
      if (error) closeChild(child);
      if (error) reject(error);
      else resolve();
    };
    const send = (message: object, failure: string) => {
      pendingSends++;
      sendCapabilityMessage(child, message, finish, failure, () => {
        pendingSends--;
        if (phase === 'acknowledged' && pendingSends === 0) finish();
      });
    };
    const onMessage = (value: unknown) => {
      if (!child.connected || child.exitCode !== null || child.signalCode !== null) {
        finish(new Error('Strict v2 capability transfer unavailable'));
      } else if (phase === 'offer' && matches(value, 'offer', expected, pid)) {
        phase = 'ack';
        send(
          { protocol, kind: 'capability', ...expected, pid, nonce, capability },
          'Strict v2 capability send failed',
        );
      } else if (phase === 'ack' && matches(value, 'ack', expected, pid) && value.nonce === nonce) {
        phase = 'acknowledged';
        child.off('message', onMessage);
        if (pendingSends === 0) finish();
      } else finish(new Error('Strict v2 capability transfer rejected'));
    };
    const onDisconnect = () => finish(new Error('Strict v2 capability transfer disconnected'));
    const onExit = () => finish(new Error('Strict v2 capability transfer child exited'));
    const onError = () => finish(new Error('Strict v2 capability transfer channel failed'));
    const timer = setTimeout(
      () => finish(new Error('Strict v2 capability transfer timed out')),
      timeoutMs,
    );
    child.on('message', onMessage);
    child.once('disconnect', onDisconnect);
    child.once('exit', onExit);
    child.once('error', onError);
    send({ protocol, kind: 'begin', ...expected, pid }, 'Strict v2 capability readiness failed');
  });
}

/**
 * Receive exactly one capability for the independently supplied root and generation.
 * The child must retain exclusive channel ownership until this promise settles and
 * subsequently acquire its execution claim and invoke bindStrictV2Prespawn. Receipt
 * does not authenticate a malicious parent or authorize execution.
 */
export function receiveStrictV2PrespawnCapability(
  binding: Binding,
  timeoutMs = 5000,
): Promise<string> {
  if (
    !isMainThread ||
    !validBinding(binding) ||
    !validTimeout(timeoutMs) ||
    !process.connected ||
    typeof process.send !== 'function' ||
    claims.parent
  )
    return Promise.reject(new Error('Strict v2 capability transfer unavailable'));
  claims.parent = true;
  const expected = { rootId: binding.rootId, generation: binding.generation };
  const send = process.send.bind(process);
  return receiveCapability(expected, send, timeoutMs);
}

function receiveCapability(
  expected: Binding,
  send: NonNullable<NodeJS.Process['send']>,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let begun = false;
    let received = false;
    let settled = false;
    const finish = (error?: Error, capability?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.off('message', onMessage);
      process.off('disconnect', onDisconnect);
      if (error || !capability) {
        closeParent();
        reject(error ?? new Error('Strict v2 capability transfer failed'));
      } else resolve(capability);
    };
    const onMessage = (value: unknown) => {
      if (!begun && process.connected && matches(value, 'begin', expected, process.pid)) {
        begun = true;
        sendParentMessage(
          send,
          { protocol, kind: 'offer', ...expected, pid: process.pid },
          finish,
          'Strict v2 capability readiness failed',
        );
        return;
      }
      if (
        !begun ||
        received ||
        !process.connected ||
        !matches(value, 'capability', expected, process.pid) ||
        !token(value.nonce) ||
        !token(value.capability)
      ) {
        finish(new Error('Strict v2 capability transfer rejected'));
        return;
      }
      received = true;
      sendParentMessage(
        send,
        { protocol, kind: 'ack', ...expected, pid: process.pid, nonce: value.nonce },
        finish,
        'Strict v2 capability acknowledgement failed',
        value.capability,
      );
    };
    const onDisconnect = () => finish(new Error('Strict v2 capability transfer disconnected'));
    const timer = setTimeout(
      () => finish(new Error('Strict v2 capability transfer timed out')),
      timeoutMs,
    );
    process.on('message', onMessage);
    process.once('disconnect', onDisconnect);
  });
}
