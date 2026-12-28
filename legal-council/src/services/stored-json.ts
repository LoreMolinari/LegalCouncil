import type { SimulationProfile } from '../types/engine.js';
import { ServiceError } from './errors.js';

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

/** Decode the stored profile of a run, which must be an object. Its fields are not checked here. */
export function parseStoredProfile(runId: string, stored: string): Partial<SimulationProfile> {
  const profile = parseStoredRunJson(runId, 'profile', stored);
  if (typeof profile !== 'object' || profile === null || Array.isArray(profile))
    throw damaged(runId, 'profile', 'a JSON object');
  return profile;
}
