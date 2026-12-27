import type { answerStrictV2Parent } from './strict-v2-handshake.js';
import {
  strictV2AcknowledgementMessage,
  strictV2ReadyMessage,
} from './strict-v2-startup-protocol.js';

const controlProtocol = 'legal-council-strict-v2-stop-1';

type HandshakeEvidence = Awaited<ReturnType<typeof answerStrictV2Parent>>;

function sendStrictV2Ipc(message: object, errorMessage: string): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      if (!process.send || !process.connected) {
        reject(new Error(errorMessage));
        return;
      }
      process.send(message, (error) => {
        if (error || !process.connected) reject(new Error(errorMessage));
        else resolve();
      });
    } catch {
      reject(new Error(errorMessage));
    }
  });
}

export function sendStrictV2Ready(kind: 'startup-ready' | 'handshake-ready'): Promise<void> {
  return sendStrictV2Ipc(strictV2ReadyMessage(kind, process.pid), 'Strict v2 readiness failed');
}

export function acknowledgeStrictV2Startup(
  evidence: HandshakeEvidence,
  result: 'accepted' | 'budget_exceeded',
): Promise<void> {
  return sendStrictV2Ipc(
    strictV2AcknowledgementMessage(
      evidence,
      result === 'accepted' ? { status: 'accepted' } : { status: 'rejected', code: result },
    ),
    'Strict v2 acknowledgement failed',
  );
}

export function receiveStrictV2StartupMessage(timeoutMs = 5000): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const finish = (error?: Error, value?: unknown) => {
      clearTimeout(timer);
      process.off('message', onMessage);
      process.off('disconnect', onDisconnect);
      if (error) reject(error);
      else resolve(value);
    };
    const onMessage = (value: unknown) => finish(undefined, value);
    const onDisconnect = () => finish(new Error('Strict v2 parent disconnected'));
    const timer = setTimeout(() => finish(new Error('Strict v2 startup timed out')), timeoutMs);
    process.once('message', onMessage);
    process.once('disconnect', onDisconnect);
    void sendStrictV2Ready('startup-ready').catch(() =>
      finish(new Error('Strict v2 startup failed')),
    );
  });
}

export function createStrictV2ControlGate(
  abort: AbortController,
  transportAbort: AbortController,
  timeoutMs = 6000,
) {
  let resolveDecision!: () => void;
  let rejectDecision!: (error: Error) => void;
  let settled = false;
  const decision = new Promise<void>((resolve, reject) => {
    resolveDecision = resolve;
    rejectDecision = reject;
  });
  void decision.catch(() => undefined);
  const finish = (error?: Error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (error) rejectDecision(error);
    else resolveDecision();
  };
  const onMessage = (value: unknown) => {
    if (
      !value ||
      typeof value !== 'object' ||
      !('protocol' in value) ||
      value.protocol !== controlProtocol ||
      !('kind' in value)
    )
      return;
    if (value.kind === 'stop') abort.abort();
    else if (value.kind !== 'start' || settled) {
      abort.abort();
      finish(new Error('Strict v2 control message rejected'));
      return;
    }
    finish();
  };
  const onDisconnect = () => {
    abort.abort();
    transportAbort.abort();
    finish(new Error('Strict v2 parent disconnected'));
  };
  const timer = setTimeout(() => finish(new Error('Strict v2 control timed out')), timeoutMs);
  process.on('message', onMessage);
  process.once('disconnect', onDisconnect);
  return {
    decision,
    close() {
      clearTimeout(timer);
      process.off('message', onMessage);
      process.off('disconnect', onDisconnect);
    },
  };
}
