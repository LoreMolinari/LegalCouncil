import type { ChildProcess } from 'node:child_process';
import { challengeStrictV2Child } from './strict-v2-handshake.js';

const strictV2StartupProtocol = 'legal-council-strict-v2-startup-1';
const acknowledgementProtocol = 'legal-council-strict-v2-admission-1';
const acknowledgementWaiters = new WeakMap<object, Promise<StrictV2Acknowledgement>>();
const acknowledgementMarker = 'legal-council-strict-v2-acknowledgement-request-1';

type StrictV2Acknowledgement =
  { status: 'accepted' } | { status: 'rejected'; code: 'budget_exceeded' };

export function strictV2AcknowledgementMessage(
  evidence: HandshakeEvidence,
  result: StrictV2Acknowledgement,
) {
  return {
    protocol: acknowledgementProtocol,
    ...evidence,
    ...result,
  };
}

export function strictV2StartupWithAcknowledgement(startup: object): object {
  return { ...startup, acknowledgementProtocol: acknowledgementMarker };
}

export function strictV2StartupAcknowledgement(
  evidence: HandshakeEvidence,
): Promise<StrictV2Acknowledgement> {
  return (
    acknowledgementWaiters.get(evidence) ??
    Promise.reject(new Error('Strict v2 acknowledgement unavailable'))
  );
}

export function strictV2ReadyMessage(kind: 'startup-ready' | 'handshake-ready', pid: number) {
  return { protocol: strictV2StartupProtocol, kind, pid };
}

type StartupState = { failed: boolean; exited: boolean; stopRequested: boolean };
type StartupPhase = 'startup-ready' | 'handshake-ready' | 'challenge';
type HandshakeEvidence = Awaited<ReturnType<typeof challengeStrictV2Child>>;

function validateAcknowledgement(
  value: unknown,
  child: ChildProcess,
  evidence: HandshakeEvidence,
): StrictV2Acknowledgement | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const message = value as Record<string, unknown>;
  if (
    message.protocol !== acknowledgementProtocol ||
    message.pid !== evidence.pid ||
    message.rootId !== evidence.rootId ||
    message.generation !== evidence.generation ||
    message.processIdentity !== evidence.processIdentity ||
    message.handshakeId !== evidence.handshakeId ||
    !child.connected ||
    child.exitCode !== null ||
    child.signalCode !== null
  )
    return undefined;
  if (message.status === 'accepted' && !('code' in message)) return { status: 'accepted' };
  if (message.status === 'rejected' && message.code === 'budget_exceeded')
    return { status: 'rejected', code: 'budget_exceeded' };
  return undefined;
}

function observeAcknowledgement(
  child: ChildProcess,
  evidence: HandshakeEvidence,
  timeoutMs: number,
): Promise<StrictV2Acknowledgement> {
  const result = new Promise<StrictV2Acknowledgement>((resolve, reject) => {
    let finished = false;
    const finish = (error?: Error, acknowledgement?: StrictV2Acknowledgement) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('disconnect', onDisconnect);
      child.off('exit', onExit);
      child.off('error', onError);
      if (error) reject(error);
      else if (acknowledgement) resolve(acknowledgement);
      else reject(new Error('Strict v2 acknowledgement unavailable'));
    };
    const onMessage = (value: unknown) => {
      const acknowledgement = validateAcknowledgement(value, child, evidence);
      if (acknowledgement) finish(undefined, acknowledgement);
      else finish(new Error('Strict v2 acknowledgement rejected'));
    };
    const onDisconnect = () => finish(new Error('Strict v2 acknowledgement disconnected'));
    const onExit = () => finish(new Error('Strict v2 acknowledgement child exited'));
    const onError = () => finish(new Error('Strict v2 acknowledgement channel failed'));
    const timer = setTimeout(
      () => finish(new Error('Strict v2 acknowledgement timed out')),
      timeoutMs,
    );
    child.on('message', onMessage);
    child.once('disconnect', onDisconnect);
    child.once('exit', onExit);
    child.once('error', onError);
  });
  void result.catch(() => undefined);
  return result;
}

function completeChallenge(
  child: ChildProcess,
  binding: { rootId: string; generation: number },
  timeoutMs: number,
  pending: () => { value: unknown } | undefined,
  finish: (error?: Error, evidence?: HandshakeEvidence) => void,
): void {
  void challengeStrictV2Child(child, binding, timeoutMs).then(
    (evidence) => {
      const queued = pending();
      if (queued) {
        finish(new Error('Strict v2 acknowledgement preceded start'));
        return;
      }
      finish(undefined, evidence);
    },
    (error: unknown) =>
      finish(error instanceof Error ? error : new Error('Strict v2 handshake failed')),
  );
}

function validReadiness(
  value: unknown,
  phase: StartupPhase,
  child: ChildProcess,
  state: StartupState,
): boolean {
  return !!(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'protocol' in value &&
    value.protocol === strictV2StartupProtocol &&
    'kind' in value &&
    value.kind === phase &&
    'pid' in value &&
    value.pid === child.pid &&
    child.connected &&
    !state.failed &&
    !state.exited &&
    !state.stopRequested
  );
}

function observeStartupAcknowledgement(
  child: ChildProcess,
  startup: object,
  evidence: HandshakeEvidence,
  timeoutMs: number,
): void {
  if (
    'acknowledgementProtocol' in startup &&
    startup.acknowledgementProtocol === acknowledgementMarker
  )
    acknowledgementWaiters.set(evidence, observeAcknowledgement(child, evidence, timeoutMs));
}

function sendStartup(child: ChildProcess, startup: object, done: (error?: Error) => void): void {
  try {
    child.send(startup, (error) => {
      done(error ? new Error('Strict v2 startup send failed') : undefined);
    });
  } catch {
    done(new Error('Strict v2 startup send failed'));
  }
}

function finishStartup(
  child: ChildProcess,
  startup: object,
  timeoutMs: number,
  evidence: HandshakeEvidence,
  pending: { value: unknown } | undefined,
  finish: (error?: Error, evidence?: HandshakeEvidence) => void,
): void {
  if (pending) finish(new Error('Strict v2 acknowledgement preceded start'));
  else {
    observeStartupAcknowledgement(child, startup, evidence, timeoutMs);
    finish(undefined, evidence);
  }
}

function startupMessageHandler(
  child: ChildProcess,
  state: StartupState,
  startup: object,
  binding: { rootId: string; generation: number },
  timeoutMs: number,
  finish: (error?: Error, evidence?: HandshakeEvidence) => void,
): (value: unknown) => void {
  let phase: StartupPhase = 'startup-ready';
  let handshakeResponseSeen = false;
  let pending: { value: unknown } | undefined;
  let startupSent = false;
  let handshakeEvidence: HandshakeEvidence | undefined;
  const finishWhenReady = () => {
    if (startupSent && handshakeEvidence)
      finishStartup(child, startup, timeoutMs, handshakeEvidence, pending, finish);
  };
  return (value) => {
    if (phase === 'challenge') {
      if (!handshakeResponseSeen) {
        handshakeResponseSeen = true;
      } else if (pending) {
        finish(new Error('Strict v2 startup message rejected'));
      } else {
        pending = { value };
      }
      return;
    }
    if (!validReadiness(value, phase, child, state)) {
      finish(new Error('Strict v2 startup readiness rejected'));
      return;
    }
    if (phase === 'startup-ready') {
      phase = 'handshake-ready';
      sendStartup(child, startup, (error) => {
        if (error) finish(error);
        else {
          startupSent = true;
          finishWhenReady();
        }
      });
      return;
    }
    phase = 'challenge';
    completeChallenge(
      child,
      binding,
      timeoutMs,
      () => pending,
      (error, evidence) => {
        if (error) finish(error);
        else {
          handshakeEvidence = evidence;
          finishWhenReady();
        }
      },
    );
  };
}

export function startStrictV2Child(
  child: ChildProcess,
  state: StartupState,
  startup: object,
  binding: { rootId: string; generation: number },
  timeoutMs: number,
): ReturnType<typeof challengeStrictV2Child> {
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = (error?: Error, evidence?: HandshakeEvidence) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('disconnect', onDisconnect);
      child.off('exit', onExit);
      child.off('error', onError);
      if (error) reject(error);
      else if (evidence) resolve(evidence);
      else reject(new Error('Strict v2 startup failed'));
    };
    const onMessage = startupMessageHandler(child, state, startup, binding, timeoutMs, finish);
    const onDisconnect = () => finish(new Error('Strict v2 startup disconnected'));
    const onExit = () => finish(new Error('Strict v2 startup child exited'));
    const onError = () => finish(new Error('Strict v2 startup channel failed'));
    const timer = setTimeout(() => finish(new Error('Strict v2 startup timed out')), timeoutMs);
    child.on('message', onMessage);
    child.once('disconnect', onDisconnect);
    child.once('exit', onExit);
    child.once('error', onError);
  });
}
