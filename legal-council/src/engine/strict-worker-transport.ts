import type { AgentCallParams } from './providers/types.js';
import {
  UndrainedTransport,
  type StrictBoundTransport,
  type StrictTransportResult,
  type StrictPreparedRequest,
  type StrictPreparedTransport,
} from './strict-worker-contract.js';

// This process-local switch is supplementary and is not a cross-process fence.
const drainingKey = Symbol.for('legal-council.strict-v2.draining-pids.v1');
const shared = globalThis as typeof globalThis & { [drainingKey]?: Set<number> };
const drainingPids = (shared[drainingKey] ??= new Set<number>());

/** Report whether this process has been explicitly marked as draining. */
export function isPidDraining(): boolean {
  return drainingPids.has(process.pid);
}

export async function callPreparedDrained(
  transport: StrictPreparedTransport,
  request: Readonly<StrictPreparedRequest>,
): Promise<StrictTransportResult> {
  return callDrained(
    { callOnce: () => transport.callPrepared(request), drain: () => transport.drain() },
    { role: '', prompt: '', tier: 0 },
  );
}

/** Mark this process as draining so the transport can reject further calls. */
export function markDraining(): void {
  drainingPids.add(process.pid);
}

/** Clear the draining flag once cleanup is complete. */
export function clearDraining(): void {
  drainingPids.delete(process.pid);
}

/** Do not expose a result or failure until the transport confirms local cleanup. */
export async function callDrained(
  transport: StrictBoundTransport,
  params: AgentCallParams,
): Promise<StrictTransportResult> {
  if (isPidDraining()) throw new UndrainedTransport();

  let result: StrictTransportResult | undefined;
  let failure: unknown;
  let callFailed = false;
  try {
    result = await transport.callOnce(params);
  } catch (error) {
    failure = error;
    callFailed = true;
  }

  try {
    await transport.drain();
  } catch {
    throw new UndrainedTransport();
  }

  if (callFailed) throw failure!;
  return result!;
}
