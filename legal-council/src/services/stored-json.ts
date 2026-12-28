import { ServiceError } from './errors.js';

/**
 * Decode a JSON column of a stored run. The app writes these columns itself, so text that does not
 * parse means the database was damaged or edited by hand: refuse with an error naming the run
 * rather than read a default that would hide a result or launch a different setup.
 */
export function parseStoredRunJson(runId: string, column: string, stored: string): unknown {
  try {
    return JSON.parse(stored);
  } catch (err) {
    throw new ServiceError(
      'precondition',
      `The stored ${column} of run ${runId} is not valid JSON. The database may be damaged: restore it from a backup.`,
      { cause: err },
    );
  }
}
