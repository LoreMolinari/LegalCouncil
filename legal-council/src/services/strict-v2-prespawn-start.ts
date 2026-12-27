import type { ChildProcess } from 'node:child_process';
import type { EventEmitter } from 'node:events';

type Evidence = Readonly<{
  rootId: string;
  generation: number;
  pid: number;
  processIdentity: string;
  handshakeId: string;
}>;

const protocol = 'legal-council-strict-v2-prespawn-start-1';

function matchesControl(value: unknown, evidence: Evidence, kind: 'start' | 'stop'): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const message = value as Record<string, unknown>;
  return (
    message.protocol === protocol &&
    message.kind === kind &&
    Reflect.ownKeys(message).length === 7 &&
    message.rootId === evidence.rootId &&
    message.generation === evidence.generation &&
    message.pid === evidence.pid &&
    message.processIdentity === evidence.processIdentity &&
    message.handshakeId === evidence.handshakeId
  );
}

export function sendStrictV2PrespawnStart(child: ChildProcess, evidence: Evidence): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      if (!child.connected || child.exitCode !== null || child.signalCode !== null)
        throw new Error('Strict v2 pre-spawn start unavailable');
      child.send({ protocol, kind: 'start', ...evidence }, (error) => {
        if (error || !child.connected) reject(new Error('Strict v2 pre-spawn start failed'));
        else resolve();
      });
    } catch {
      reject(new Error('Strict v2 pre-spawn start failed'));
    }
  });
}

export function sendStrictV2PrespawnStop(child: ChildProcess, evidence: Evidence): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      if (!child.connected || child.exitCode !== null || child.signalCode !== null)
        throw new Error('Strict v2 pre-spawn stop unavailable');
      child.send({ protocol, kind: 'stop', ...evidence }, (error) => {
        if (error) reject(new Error('Strict v2 pre-spawn stop failed'));
        else resolve();
      });
    } catch {
      reject(new Error('Strict v2 pre-spawn stop failed'));
    }
  });
}

export function waitStrictV2PrespawnStart(
  evidence: Evidence,
  assertHeld: () => void,
  timeoutMs: number,
  channel: EventEmitter = process,
): { ready: Promise<void>; assertValid(): void; stopRequested(): boolean; close(): void } {
  let finish!: (error?: Error) => void;
  let settled = false;
  let started = false;
  let stopped = false;
  let invalid: Error | undefined;
  let close!: () => void;
  const ready = new Promise<void>((resolve, reject) => {
    finish = (error) => {
      if (error) invalid ??= error;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else {
        started = true;
        resolve();
      }
    };
    const onMessage = (value: unknown) => {
      try {
        assertHeld();
        if (!settled && matchesControl(value, evidence, 'start')) finish();
        else if (started && !stopped && matchesControl(value, evidence, 'stop')) stopped = true;
        else throw new Error('Strict v2 pre-spawn start rejected');
      } catch {
        finish(new Error('Strict v2 pre-spawn start rejected'));
      }
    };
    const onDisconnect = () => finish(new Error('Strict v2 pre-spawn start disconnected'));
    const timer = setTimeout(
      () => finish(new Error('Strict v2 pre-spawn start timed out')),
      timeoutMs,
    );
    channel.on('message', onMessage);
    channel.once('disconnect', onDisconnect);
    close = () => {
      clearTimeout(timer);
      channel.off('message', onMessage);
      channel.off('disconnect', onDisconnect);
    };
  });
  void ready.catch(() => undefined);
  return {
    ready,
    assertValid() {
      if (invalid) throw invalid;
      if (!started) throw new Error('Strict v2 pre-spawn start not received');
      assertHeld();
    },
    stopRequested: () => stopped,
    close: () => close(),
  };
}
