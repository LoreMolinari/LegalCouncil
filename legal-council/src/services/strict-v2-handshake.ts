import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isMainThread } from 'node:worker_threads';
import type { ChildProcess } from 'node:child_process';

const protocol = 'legal-council-strict-v2-handshake-1';
const claimsKey = Symbol.for('legal-council.strict-v2.handshake.claims.v1');
const shared = globalThis as typeof globalThis & {
  [claimsKey]?: { claimedChildren: WeakSet<ChildProcess>; parentChannelClaimed: boolean };
};
const claims = (shared[claimsKey] ??= {
  claimedChildren: new WeakSet<ChildProcess>(),
  parentChannelClaimed: false,
});

interface StrictV2HandshakeBinding {
  rootId: string;
  generation: number;
}

interface StrictV2HandshakeEvidence extends StrictV2HandshakeBinding {
  readonly rootId: string;
  readonly generation: number;
  readonly pid: number;
  readonly processIdentity: string;
  readonly handshakeId: string;
}

function validBinding(binding: StrictV2HandshakeBinding): boolean {
  return (
    typeof binding?.rootId === 'string' &&
    binding.rootId.length > 0 &&
    binding.rootId.length <= 512 &&
    binding.rootId.trim() === binding.rootId &&
    Number.isSafeInteger(binding.generation) &&
    binding.generation > 0
  );
}

function validToken(token: unknown): token is string {
  return typeof token === 'string' && /^[a-f0-9]{64}$/.test(token);
}

function digest(...parts: (string | number)[]): string {
  return createHash('sha256')
    .update(JSON.stringify([protocol, ...parts]))
    .digest('hex');
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function validResponse(
  value: unknown,
  child: ChildProcess,
  evidence: StrictV2HandshakeEvidence,
  challenge: string,
): boolean {
  const response = record(value);
  return !!(
    response &&
    response.protocol === protocol &&
    response.kind === 'response' &&
    response.pid === evidence.pid &&
    response.rootId === evidence.rootId &&
    response.generation === evidence.generation &&
    validToken(response.challenge) &&
    timingSafeEqual(Buffer.from(response.challenge, 'hex'), Buffer.from(challenge, 'hex')) &&
    child.connected &&
    child.exitCode === null &&
    child.signalCode === null
  );
}

function validRequest(
  value: unknown,
  binding: StrictV2HandshakeBinding,
): (Record<string, unknown> & { challenge: string }) | null {
  const request = record(value);
  return request &&
    request.protocol === protocol &&
    request.kind === 'challenge' &&
    request.pid === process.pid &&
    request.rootId === binding.rootId &&
    request.generation === binding.generation &&
    validToken(request.challenge) &&
    process.connected
    ? (request as Record<string, unknown> & { challenge: string })
    : null;
}

function childAvailable(
  child: ChildProcess,
  binding: StrictV2HandshakeBinding,
  timeoutMs: number,
): boolean {
  return (
    isMainThread &&
    validBinding(binding) &&
    Number.isSafeInteger(timeoutMs) &&
    timeoutMs >= 1 &&
    timeoutMs <= 60_000 &&
    Number.isSafeInteger(child.pid) &&
    !!child.pid &&
    child.pid > 0 &&
    child.connected &&
    !claims.claimedChildren.has(child) &&
    child.exitCode === null &&
    child.signalCode === null
  );
}

function parentAvailable(binding: StrictV2HandshakeBinding, timeoutMs: number): boolean {
  return (
    isMainThread &&
    validBinding(binding) &&
    Number.isSafeInteger(timeoutMs) &&
    timeoutMs >= 1 &&
    timeoutMs <= 60_000 &&
    !!process.connected &&
    !claims.parentChannelClaimed &&
    typeof process.send === 'function'
  );
}

function unavailable(): Promise<never> {
  return Promise.reject(new Error('Strict v2 handshake unavailable'));
}

/**
 * Issue one challenge over an already-created private Node IPC channel. Evidence binds the
 * observed child PID, fresh channel challenge, root and generation. It is not an OS process
 * start token, durable lease, authentication against a malicious child, or launch authority.
 * Duplicate module instances in the same realm share channel claims; other realms and
 * processes do not. The caller must exclusively own the channel and close it on failure.
 */
export function challengeStrictV2Child(
  child: ChildProcess,
  binding: StrictV2HandshakeBinding,
  timeoutMs = 5000,
): Promise<StrictV2HandshakeEvidence> {
  if (!childAvailable(child, binding, timeoutMs))
    return Promise.reject(new Error('Strict v2 handshake unavailable'));

  claims.claimedChildren.add(child);
  const pid = child.pid!;
  const { rootId, generation } = binding;
  const challenge = randomBytes(32).toString('hex');
  const handshakeId = digest('handshake', pid, rootId, generation, challenge);
  const processIdentity = digest('process', pid, rootId, generation, challenge);
  const evidence = Object.freeze({ pid, rootId, generation, processIdentity, handshakeId });

  return new Promise((resolve, reject) => {
    let settled = false;
    let sent = false,
      received = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('disconnect', onDisconnect);
      child.off('exit', onExit);
      child.off('error', onError);
      if (error) reject(error);
      else resolve(evidence);
    };
    const onMessage = (value: unknown) => {
      if (received || !validResponse(value, child, evidence, challenge)) {
        finish(new Error('Strict v2 handshake response rejected'));
        return;
      }
      received = true;
      if (sent) finish();
    };
    const onDisconnect = () => finish(new Error('Strict v2 handshake disconnected'));
    const onExit = () => finish(new Error('Strict v2 handshake child exited'));
    const onError = () => finish(new Error('Strict v2 handshake channel failed'));
    const timer = setTimeout(() => finish(new Error('Strict v2 handshake timed out')), timeoutMs);
    child.on('message', onMessage);
    child.once('disconnect', onDisconnect);
    child.once('exit', onExit);
    child.once('error', onError);
    try {
      child.send({ protocol, kind: 'challenge', pid, rootId, generation, challenge }, (error) => {
        if (error) finish(new Error('Strict v2 handshake send failed'));
        else {
          sent = true;
          if (received) finish();
        }
      });
    } catch {
      finish(new Error('Strict v2 handshake send failed'));
    }
  });
}

/**
 * Answer at most one challenge, only when it names this main-thread process and the
 * independently supplied expected binding. This provides channel participation, not
 * independent OS verification of the process creation time or durable lease ownership.
 * The claim is shared by duplicate module instances in this realm, not across realms.
 */
export function answerStrictV2Parent(
  binding: StrictV2HandshakeBinding,
  timeoutMs = 5000,
): Promise<StrictV2HandshakeEvidence> {
  if (!parentAvailable(binding, timeoutMs)) return unavailable();

  claims.parentChannelClaimed = true;
  const rootId = binding.rootId;
  const generation = binding.generation;
  const send = process.send!.bind(process);
  return new Promise((resolve, reject) => {
    let settled = false;
    let received = false;
    const finish = (error?: Error, evidence?: StrictV2HandshakeEvidence) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.off('message', onMessage);
      process.off('disconnect', onDisconnect);
      if (error) reject(error);
      else if (evidence) resolve(evidence);
      else reject(new Error('Strict v2 handshake failed'));
    };
    const onMessage = (value: unknown) => {
      if (received) {
        finish(new Error('Strict v2 handshake challenge replayed'));
        return;
      }
      received = true;
      const request = validRequest(value, { rootId, generation });
      if (!request) {
        finish(new Error('Strict v2 handshake challenge rejected'));
        return;
      }
      const challenge = request.challenge;
      const evidence = Object.freeze({
        pid: process.pid,
        rootId,
        generation,
        processIdentity: digest('process', process.pid, rootId, generation, challenge),
        handshakeId: digest('handshake', process.pid, rootId, generation, challenge),
      });
      try {
        send(
          { protocol, kind: 'response', pid: process.pid, rootId, generation, challenge },
          (error) => {
            if (error || !process.connected) finish(new Error('Strict v2 handshake send failed'));
            else finish(undefined, evidence);
          },
        );
      } catch {
        finish(new Error('Strict v2 handshake send failed'));
      }
    };
    const onDisconnect = () => finish(new Error('Strict v2 handshake disconnected'));
    const timer = setTimeout(() => finish(new Error('Strict v2 handshake timed out')), timeoutMs);
    process.on('message', onMessage);
    process.once('disconnect', onDisconnect);
  });
}
