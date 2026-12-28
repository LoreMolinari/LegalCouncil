/**
 * Locations of Legal Council data on disk.
 * All paths derive from the user's home directory, so tests redirect HOME.
 */

import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

/** Root of all Legal Council data (database, managed documents, API token). */
export function dataDir(): string {
  const home = homedir();
  // A relative HOME would put case data and the API token under the current folder.
  if (!isAbsolute(home)) throw new Error('The home folder (HOME) must be an absolute path');
  return join(home, '.legal-council');
}

/** Managed copies of uploaded documents, one folder per case. */
export function documentsDir(): string {
  return join(dataDir(), 'documents');
}

/** Local API bearer token file. */
export function apiTokenPath(): string {
  return join(dataDir(), 'api-token');
}
