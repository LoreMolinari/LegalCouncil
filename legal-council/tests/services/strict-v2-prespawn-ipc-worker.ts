import { createHash } from 'node:crypto';
import { receiveStrictV2PrespawnCapability } from '../../src/services/strict-v2-prespawn-ipc.js';

const mode = process.argv[2];
const protocol = 'legal-council-strict-v2-prespawn-capability-1';
const binding = { rootId: 'root', generation: 2 };

function isKind(message: unknown, kind: string): boolean {
  return !!message && typeof message === 'object' && 'kind' in message && message.kind === kind;
}

/**
 * Hold the acknowledgement's send callback until a second capability message has arrived.
 * Without this, the receiver may finish before the duplicate is delivered, and a duplicate
 * after completion is ignored rather than rejected.
 */
function holdAcknowledgementUntilDuplicate(): void {
  const original = process.send!.bind(process);
  let capabilities = 0;
  let release: (() => void) | undefined;
  process.send = ((message: unknown, callback?: (error: Error | null) => void) =>
    original(message, (error: Error | null) => {
      if (!callback) return;
      if (!isKind(message, 'ack') || capabilities > 1) callback(error);
      else release = () => callback(error);
    })) as typeof process.send;
  process.on('message', (message: unknown) => {
    if (!isKind(message, 'capability')) return;
    capabilities++;
    if (capabilities > 1) setImmediate(() => release?.());
  });
}

async function main(): Promise<void> {
  if (mode === 'receive-callbacks') {
    await receiveStrictV2PrespawnCapability(binding, 3000);
    process.send?.({ kind: 'after-ack' });
    return;
  }
  if (mode === 'receive-adversarial' || mode === 'receive-duplicate') {
    if (mode === 'receive-duplicate') holdAcknowledgementUntilDuplicate();
    await receiveStrictV2PrespawnCapability(binding, 1000);
    process.send?.({ kind: 'unexpected-success' });
    return;
  }
  if (mode === 'receive' || mode === 'wrong-root' || mode === 'wrong-generation') {
    const expected = {
      rootId: mode === 'wrong-root' ? 'other' : binding.rootId,
      generation: mode === 'wrong-generation' ? 3 : binding.generation,
    };
    const capability = await receiveStrictV2PrespawnCapability(expected, 3000);
    const duplicate = await receiveStrictV2PrespawnCapability(expected).then(
      () => false,
      () => true,
    );
    process.send?.({
      kind: 'result',
      hash: createHash('sha256').update(capability).digest('hex'),
      duplicate,
      argv: process.argv,
      env: Object.values(process.env),
    });
    return;
  }
  if (mode === 'silent') {
    process.on('message', () => undefined);
    return;
  }
  if (mode === 'disconnect') {
    process.disconnect();
    return;
  }
  if (mode === 'exit') process.exit(0);
  process.on('message', (message: unknown) => {
    if (message && typeof message === 'object' && 'kind' in message && message.kind === 'begin') {
      const offer = { protocol, kind: 'offer', ...binding, pid: process.pid };
      process.send?.(mode === 'wrong-pid' ? { ...offer, pid: process.pid + 1 } : offer);
      if (mode === 'duplicate-ready') process.send?.(offer);
      return;
    }
    if (!message || typeof message !== 'object' || !('nonce' in message)) return;
    if (mode === 'wrong-ack')
      process.send?.({
        protocol,
        kind: 'ack',
        ...binding,
        pid: process.pid,
        nonce: '0'.repeat(64),
      });
    if (mode === 'disconnect-after-capability') process.disconnect();
  });
}

void main().catch(() => {
  process.exitCode = 1;
  if (process.connected) process.disconnect();
});
