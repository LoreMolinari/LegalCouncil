import type Database from 'better-sqlite3';
import { ServiceError } from './errors.js';
import type { LaunchRegistry } from './launch-registry.js';
import { validateLaunch } from './run-launch.js';
import { readConfig } from './settings.js';
import { prepareStrictV2MockLaunch } from './strict-v2-launch-preparation.js';
import { observeStrictV2Progress } from './strict-v2-progress.js';
import { superviseStrictV2MockLaunch } from './strict-v2-supervisor.js';
import type { RunCostEvent, RunProgressEvent } from './run-spawn.js';

interface StrictV2MockLaunchOptions {
  registry: LaunchRegistry;
  capUsd?: number;
  onProgress?: (event: RunProgressEvent) => void;
  onCost?: (event: RunCostEvent) => void;
}

function notify<Event>(callback: ((event: Event) => void) | undefined, event: Event): void {
  try {
    callback?.(event);
  } catch {
    return;
  }
}

async function awaitStartup(
  worker: ReturnType<typeof superviseStrictV2MockLaunch>,
  done: ReturnType<typeof superviseStrictV2MockLaunch>['done'],
): Promise<void> {
  let startup: Awaited<typeof worker.startup>;
  try {
    startup = await worker.startup;
  } catch (error) {
    worker.stop();
    await done;
    throw error;
  }
  if (startup.status === 'accepted') return;
  worker.stop();
  await done;
  if (startup.status === 'rejected')
    throw new ServiceError(
      'budget_exceeded',
      'Launching this run would exceed the estimated global budget. Costs are estimates, not provider charges.',
    );
  throw new ServiceError('precondition', 'Strict v2 mock launch acknowledgement unavailable');
}

/**
 * Explicit, internal integration for a configured offline mock launch. Unlike startLaunch,
 * startup is acknowledged only after reservation. By default any reservation remains held after
 * exit; opt-in settlement requires an authenticated clean exit, durable drain and offline replay,
 * including after a graceful stop. Uncertain evidence retains the reservation. This does not
 * enable resume.
 */
export async function startStrictV2MockLaunch(
  db: Database.Database,
  runId: string,
  options: StrictV2MockLaunchOptions,
  settlement?: { afterCleanExit: true },
) {
  if (
    Object.keys(options).some(
      (key) => !['registry', 'capUsd', 'onProgress', 'onCost'].includes(key),
    ) ||
    (options.onProgress !== undefined && typeof options.onProgress !== 'function') ||
    (options.onCost !== undefined && typeof options.onCost !== 'function')
  )
    throw new ServiceError('validation', 'Strict v2 mock launch options are incompatible');
  if (readConfig(db).default_provider.value !== 'mock')
    throw new ServiceError(
      'precondition',
      'Strict v2 launch requires the configured mock provider',
    );
  const launch = await validateLaunch(db, runId, options, () => {});
  if (readConfig(db).default_provider.value !== 'mock')
    throw new ServiceError(
      'precondition',
      'Strict v2 launch requires the configured mock provider',
    );
  const prepared = prepareStrictV2MockLaunch(db, launch);
  const observer = observeStrictV2Progress({
    db,
    rootId: runId,
    generation: 1,
    cap: launch.cap,
    onProgress: (event) => notify(options.onProgress, event),
    onCost: (event) => notify(options.onCost, event),
    onError: () => {},
  });
  let worker: ReturnType<typeof superviseStrictV2MockLaunch>;
  try {
    worker = superviseStrictV2MockLaunch(
      options.registry,
      db,
      prepared,
      settlement?.afterCleanExit ? { settleAfterCleanExit: true } : undefined,
    );
  } catch (error) {
    observer.close();
    throw error;
  }
  const done = worker.done.finally(() => observer.close());
  await awaitStartup(worker, done);
  return { runId, done, stop: worker.stop };
}
