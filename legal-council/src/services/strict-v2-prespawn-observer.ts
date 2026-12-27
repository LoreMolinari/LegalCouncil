import type { startStrictV2Child } from './strict-v2-startup-protocol.js';

type Evidence = Awaited<ReturnType<typeof startStrictV2Child>>;

export function transferStrictV2PrespawnMessage(
  value: unknown,
  evidence: Evidence,
  phase: 'offer' | 'ack' | 'bound',
): 'ack' | 'bound' | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const message = value as Record<string, unknown>;
  if (
    message.protocol !== 'legal-council-strict-v2-prespawn-capability-1' ||
    message.rootId !== evidence.rootId ||
    message.generation !== evidence.generation ||
    message.pid !== evidence.pid
  )
    return undefined;
  if (phase === 'offer' && message.kind === 'offer') return 'ack';
  if (
    phase === 'ack' &&
    message.kind === 'ack' &&
    typeof message.nonce === 'string' &&
    /^[a-f0-9]{64}$/.test(message.nonce)
  )
    return 'bound';
  return undefined;
}
