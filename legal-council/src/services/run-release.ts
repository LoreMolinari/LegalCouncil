/** Release the budget reservation of a run whose processes ended without settling it. */

import type Database from 'better-sqlite3';
import {
  checkRunRelease,
  releaseRunReservation,
  type ReleaseAmounts,
  type ReleaseRefusal,
} from '../db/run-release.js';
import { RELEASE_QUIET_MINUTES } from '../db/run-release-activity.js';
import { ServiceError } from './errors.js';
import type { LaunchRegistry } from './launch-registry.js';

/** Stored with a released run and its unfinished sub-runs. */
const RELEASED_RUN_MESSAGE =
  'released by the user: the process that ran this simulation stopped before it finished; its ' +
  'full cost cap counts as spent, because the provider may have charged for calls already sent';

function refusalError(runId: string, refusal: ReleaseRefusal): ServiceError {
  const conflict = (text: string) => new ServiceError('conflict', text);
  const blocked = (text: string) => new ServiceError('precondition', text);
  switch (refusal.reason) {
    case 'not_found':
      return new ServiceError('not_found', `Run not found: ${runId}`);
    case 'sub_run':
      return conflict(`${runId} is a sub-run. Release its run instead: ${refusal.parentId}`);
    case 'already_released':
      return conflict(`Run ${runId} was already released.`);
    case 'not_running':
      return conflict(`Run ${runId} is ${refusal.status} and holds no reservation.`);
    case 'launching':
      return conflict(`Run ${runId} is active in this process.`);
    case 'legacy':
      return blocked(
        `Run ${runId} was started by an older version, without the records a release needs.`,
      );
    case 'unsafe_evidence':
      return blocked(
        `The stored records of run ${runId} are incomplete or inconsistent, so it cannot be released.`,
      );
    case 'process_alive_or_unknown':
      return conflict(
        `A process that can send calls for run ${runId} is still running, or cannot be shown to have ended. ` +
          'Stop it and try again. If the system has given its process ID to another program, restart the computer first.',
      );
    case 'claimed':
      return conflict(
        `Another process is working on run ${runId}, or its lock files cannot be used. Try again later.`,
      );
    case 'recent':
      return conflict(
        `Run ${runId} recorded activity less than ${RELEASE_QUIET_MINUTES} minutes ago and may still be finishing. ` +
          `Wait ${RELEASE_QUIET_MINUTES} minutes and try again.`,
      );
    case 'clock_unclear':
      return conflict(
        `The times stored for run ${runId} are missing or in the future, for example after a clock change, ` +
          `so its age is unknown. This attempt was noted: wait ${RELEASE_QUIET_MINUTES} minutes and try again.`,
      );
  }
}

const contextFor = (registry: LaunchRegistry, now: number) => ({
  isLaunching: (runId: string) => registry.has(runId),
  now,
});

/** What a release would record now. Throws a ServiceError with the reason when it is refused. */
export function previewRunRelease(
  db: Database.Database,
  runId: string,
  registry: LaunchRegistry,
  now: number = Date.now(),
): ReleaseAmounts {
  const result = checkRunRelease(db, runId, contextFor(registry, now));
  if (!result.ok) throw refusalError(runId, result);
  return result.amounts;
}

/** Release the run. The user must have confirmed it; every condition is checked again here. */
export function releaseRun(
  db: Database.Database,
  runId: string,
  registry: LaunchRegistry,
  now: number = Date.now(),
): ReleaseAmounts {
  const context = contextFor(registry, now);
  const result = releaseRunReservation(db, runId, RELEASED_RUN_MESSAGE, context);
  if (!result.ok) throw refusalError(runId, result);
  return result.amounts;
}
