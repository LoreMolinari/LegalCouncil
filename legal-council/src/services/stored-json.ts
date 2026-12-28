import type { SimulationProfile } from '../types/engine.js';
import { ServiceError } from './errors.js';
import { parseProfile, validateAxes, type Axes } from './run-setup.js';

function damaged(runId: string, column: string, problem: string, cause?: unknown): ServiceError {
  return new ServiceError(
    'precondition',
    `The stored ${column} of run ${runId} is not ${problem}. The database may be damaged: restore it from a backup.`,
    { cause },
  );
}

/**
 * Decode a JSON column of a stored run. The app writes these columns itself, so text that does not
 * parse means the database was damaged or edited by hand: refuse with an error naming the run
 * rather than read a default that would hide a result or launch a different setup.
 */
export function parseStoredRunJson(runId: string, column: string, stored: string): unknown {
  try {
    return JSON.parse(stored);
  } catch (err) {
    throw damaged(runId, column, 'valid JSON', err);
  }
}

/**
 * Decode the stored profile of a run, which must be an object with every profile field. The app
 * always stores complete profiles; only a run from before profiles were stored has `{}`, and no
 * version could launch it.
 */
export function parseStoredProfile(runId: string, stored: string): SimulationProfile {
  const input = parseStoredRunJson(runId, 'profile', stored);
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw damaged(runId, 'profile', 'a JSON object');
  let profile: SimulationProfile;
  try {
    profile = parseProfile(input);
  } catch (err) {
    throw damaged(
      runId,
      'profile',
      `valid (${err instanceof Error ? err.message : 'unknown'})`,
      err,
    );
  }
  const missing = Object.keys(profile).filter((key) => !(key in input));
  if (missing.length > 0)
    throw new ServiceError(
      'precondition',
      `The stored profile of run ${runId} is incomplete: it has no ${missing.join(', ')}. Create the run again.`,
    );
  return profile;
}

/** Decode the stored axes of a run, which must be a list of complete axes. */
export function parseStoredAxes(runId: string, stored: string): Axes {
  const axes = parseStoredRunJson(runId, 'axes', stored);
  try {
    validateAxes(axes, false);
  } catch (err) {
    const detail = err instanceof Error ? ` (${err.message})` : '';
    throw damaged(runId, 'axes', `a list of complete axes${detail}`, err);
  }
  return axes as Axes;
}
