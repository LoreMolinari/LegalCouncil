/** Helpers shared by the runs commands. */

import type Database from 'better-sqlite3';
import { getRunRecord } from '../../services/run-reads.js';
import type { OutputMode } from '../output.js';
import { fail } from '../fail.js';

/** The run row, or a `Run not found` failure (exit 1) when it does not exist. */
export function requireRun(
  db: Database.Database,
  mode: OutputMode,
  runId: string,
): NonNullable<ReturnType<typeof getRunRecord>> {
  const run = getRunRecord(db, runId);
  if (!run) fail(mode, new Error(`Run not found: ${runId}`));
  return run;
}
