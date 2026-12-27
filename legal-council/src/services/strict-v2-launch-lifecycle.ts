import type { ChildStatus } from '../types/run-store.js';
import { ServiceError } from './errors.js';
import type { LaunchRegistry } from './launch-registry.js';

export type StrictV2WorkerLifecycleResult =
  | { status: ChildStatus }
  | { status: 'interrupted' | 'error' | 'uncertain' | 'undrained'; reason: string };

type StrictV2LifecycleOutcome =
  | { status: 'settled'; workerStatus: ChildStatus }
  | {
      status: 'reservation_retained';
      reason:
        | 'interrupted'
        | 'worker_failed'
        | 'worker_uncertain'
        | 'undrained'
        | 'settlement_unconfirmed';
    };

/**
 * Diagnostic orchestration seam, not launch authorization. A successful worker must have
 * drained all transports; a separate fenced settlement must commit before a reservation is
 * considered released. Every rejection and unconfirmed result retains the reservation.
 */
export async function completeStrictV2Lifecycle(
  runWorker: () => Promise<StrictV2WorkerLifecycleResult>,
  settle: (status: ChildStatus) => Promise<boolean>,
): Promise<StrictV2LifecycleOutcome> {
  let result: StrictV2WorkerLifecycleResult;
  try {
    result = await runWorker();
  } catch {
    return { status: 'reservation_retained', reason: 'worker_uncertain' };
  }
  if (!result || typeof result !== 'object')
    return { status: 'reservation_retained', reason: 'worker_uncertain' };
  if (result.status === 'undrained') return { status: 'reservation_retained', reason: 'undrained' };
  if (result.status === 'uncertain')
    return { status: 'reservation_retained', reason: 'worker_uncertain' };
  if (result.status === 'interrupted')
    return { status: 'reservation_retained', reason: 'interrupted' };
  if (result.status === 'error') return { status: 'reservation_retained', reason: 'worker_failed' };
  if (!['completed', 'stopped', 'stopped_at_cap'].includes(result.status))
    return { status: 'reservation_retained', reason: 'worker_uncertain' };
  try {
    if ((await settle(result.status)) === true)
      return { status: 'settled', workerStatus: result.status };
  } catch {
    // An unknown settlement outcome cannot release the caller's reservation.
  }
  return { status: 'reservation_retained', reason: 'settlement_unconfirmed' };
}
/**
 * Track a diagnostic lifecycle before starting any asynchronous worker work. Failure to
 * register refuses before the worker is called. This is not a durable lease or launch gate.
 */
export function trackStrictV2Lifecycle(
  registry: LaunchRegistry,
  rootId: string,
  runWorker: (signal: AbortSignal) => Promise<StrictV2WorkerLifecycleResult>,
  settle: (status: ChildStatus) => Promise<boolean>,
): { done: Promise<StrictV2LifecycleOutcome>; stop(): void } {
  const abort = new AbortController();
  let begin!: () => void;
  const ready = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const done = ready
    .then(() => completeStrictV2Lifecycle(() => runWorker(abort.signal), settle))
    .finally(() => registry.unregister(rootId, done));
  const stop = () => abort.abort();
  if (!registry.register(rootId, { stopGracefully: stop, done })) {
    throw new ServiceError('conflict', 'Run is already active or the registry is shutting down');
  }
  begin();
  return { done, stop };
}
