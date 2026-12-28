import type Database from 'better-sqlite3';
import { claimStrictV2Execution } from './strict-v2-execution-claim.js';
import { claimStrictV2Parent } from './strict-v2-parent-claim.js';

interface RootClaim {
  assertHeld(): void;
  release(): void;
}

/**
 * Hold the execution and parent claim of every root, proving no cooperating worker holds one.
 * Returns undefined when one is unavailable. Claims need a file database; no worker can hold a
 * claim on an in-memory one, so it yields none.
 */
export function claimStrictV2Roots(
  db: Database.Database,
  roots: readonly string[],
): RootClaim[] | undefined {
  if (db.memory || roots.length === 0) return [];
  const held: RootClaim[] = [];
  try {
    for (const root of roots) {
      held.push(claimStrictV2Execution(db, root));
      held.push(claimStrictV2Parent(db, root));
    }
    return held;
  } catch {
    releaseStrictV2Roots(held);
    return undefined;
  }
}

/** A claim that fails to release stays retained by its module and only blocks its own root,
 * which the caller has ended or left as it was. */
export function releaseStrictV2Roots(claims: readonly RootClaim[]): void {
  for (const claim of claims) {
    try {
      claim.release();
    } catch {
      // Retained until the process exits.
    }
  }
}
