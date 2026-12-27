import type Database from 'better-sqlite3';
import { validateLaunch } from '../../src/services/run-launch.js';
import { reserveAndCreateChildren } from '../../src/services/legacy-run-launch.js';
import { spawnRun, type LegacyLaunchOptions } from '../../src/services/legacy-run-spawn.js';

export async function startLegacyLaunch(
  db: Database.Database,
  runId: string,
  options: LegacyLaunchOptions,
  log: (message: string) => void = () => {},
) {
  const launch = await validateLaunch(db, runId, options, log);
  reserveAndCreateChildren(db, runId, launch);
  return spawnRun(db, runId, launch, options);
}
