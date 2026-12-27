import type Database from 'better-sqlite3';
import { listStrictV2UnboundCandidates } from '../db/strict-v2-unbound-candidates.js';
import type { LaunchRegistry } from './launch-registry.js';
import {
  recoverExperimentalPricedStrictV2UnboundAdmission,
  recoverStrictV2UnboundAdmission,
} from './strict-v2-prespawn-recovery.js';

interface StrictV2RecoveryWarning {
  rootId?: string;
  error: unknown;
}

export function recoverStrictV2UnboundAdmissions(
  db: Database.Database,
  registry: LaunchRegistry,
  warn: (warning: StrictV2RecoveryWarning) => void,
): void {
  let roots: string[];
  try {
    roots = listStrictV2UnboundCandidates(db);
  } catch (error) {
    warn({ error });
    return;
  }
  for (const rootId of roots) {
    if (registry.has(rootId)) continue;
    try {
      recoverStrictV2UnboundAdmission(db, rootId);
    } catch {
      try {
        recoverExperimentalPricedStrictV2UnboundAdmission(db, rootId);
      } catch (error) {
        warn({ rootId, error });
      }
    }
  }
}
