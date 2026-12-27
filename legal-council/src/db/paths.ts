/**
 * Locations of Legal Council data on disk.
 * All paths derive from the user's home directory, so tests redirect HOME.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

/** Root of all Legal Council data (database, managed documents, API token). */
export function dataDir(): string {
  return join(homedir(), '.legal-council');
}

/** Managed copies of uploaded documents, one folder per case. */
export function documentsDir(): string {
  return join(dataDir(), 'documents');
}

/** Local API bearer token file. */
export function apiTokenPath(): string {
  return join(dataDir(), 'api-token');
}
