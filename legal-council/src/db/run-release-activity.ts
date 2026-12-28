/**
 * How long ago a strict run last recorded anything. A worker that has just exited cleanly may
 * still be settled by its supervisor, so a release waits until the run has been quiet.
 */

import type Database from 'better-sqlite3';
import { deleteAppState, getAppState, setAppState } from './app-state.js';
import { canonicalJsonSha256 } from './strict-v2-canonical.js';
import { STRICT_V2_RECOVERY_PREFIX } from './strict-v2-root-event.js';

/** Minutes without recorded activity before a run can be released. */
export const RELEASE_QUIET_MINUTES = 5;
const QUIET_MS = RELEASE_QUIET_MINUTES * 60_000;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

const noteKey = (rootId: string) => `run_release.first_seen.${rootId}`;

/**
 * Every time the run itself stored: heartbeat, each journal event (launch, calls, checkpoints and
 * drain) and each attempt. Crash recovery writes its own later times when it fences a dead worker.
 * Those are not activity of the run, and a fenced attempt can no longer settle, so they are left out.
 */
function recordedTimes(db: Database.Database, rootId: string): string[] {
  return db
    .prepare(
      `SELECT created_at FROM main.strict_v2_journal
         WHERE root_id = @root AND substr(operation_id, 1, length(@recovery)) <> @recovery
       UNION SELECT started_at FROM main.strict_v2_attempts WHERE root_id = @root
       UNION SELECT ended_at FROM main.strict_v2_attempts
         WHERE root_id = @root AND ended_at IS NOT NULL AND state <> 'orphaned'
       UNION SELECT heartbeat_at FROM main.runs WHERE id = @root AND heartbeat_at IS NOT NULL
       ORDER BY 1`,
    )
    .pluck()
    .all({ root: rootId, recovery: STRICT_V2_RECOVERY_PREFIX }) as string[];
}

/**
 * `quiet` when the latest recorded time is old enough. A missing, unreadable or future time says
 * nothing about age (the clock may have changed), so the run is then timed from the first release
 * attempt that saw exactly these times. That first sight is stored, which writes to the database.
 */
export function releaseActivity(
  db: Database.Database,
  rootId: string,
  now: number,
): 'quiet' | 'recent' | 'clock_unclear' {
  const texts = recordedTimes(db, rootId);
  const times = texts.map((text) => (ISO.test(text) ? Date.parse(text) : NaN));
  // NaN fails the comparison, so an unreadable time counts as unclear.
  if (times.length > 0 && times.every((time) => time <= now))
    return times.every((time) => now - time >= QUIET_MS) ? 'quiet' : 'recent';
  const evidence = canonicalJsonSha256(texts);
  const seen = getAppState<{ evidence: string; at: number }>(db, noteKey(rootId));
  if (seen?.evidence === evidence && seen.at <= now)
    return now - seen.at >= QUIET_MS ? 'quiet' : 'clock_unclear';
  setAppState(db, noteKey(rootId), { evidence, at: now });
  return 'clock_unclear';
}

export function forgetReleaseActivity(db: Database.Database, rootId: string): void {
  deleteAppState(db, noteKey(rootId));
}
