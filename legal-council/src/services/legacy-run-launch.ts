/** Legacy in-process reservation protocol for the engine service test seam only. */

import type Database from 'better-sqlite3';
import { getRunById, replaceChildRuns, setOwnerAndCap, updateRun } from '../db/runs.js';
import type { Run } from '../db/types.js';
import { requireFinalizedDossier } from './run-estimate.js';
import { recoverOrphanedRuns } from './run-recovery.js';
import { fingerprintLaunchDossier } from './launch-dossier.js';
import { assertLaunchWithinGlobalBudget, type ValidatedLaunch } from './run-launch.js';
import { ServiceError } from './errors.js';

export function reserveAndCreateChildren(
  db: Database.Database,
  runId: string,
  launch: ValidatedLaunch,
): void {
  if (runId !== launch.run.id) {
    throw new ServiceError('conflict', 'The validated launch does not match the requested run');
  }
  recoverOrphanedRuns(db, launch.registry);
  const { run, cap, startedAt } = launch;
  db.transaction(() => {
    const current = getRunById(db, runId);
    if (!current) throw new ServiceError('not_found', `Run not found: ${runId}`);
    const expected = 'pending';
    if (current.status !== expected || current.parent_run_id !== null) {
      throw new ServiceError(
        'conflict',
        current.status === 'running'
          ? `Run ${runId} is already running`
          : `Run ${runId} is ${current.status}; only ${expected} root runs can be launched`,
      );
    }
    assertUnchangedLaunchSetup(current, run);
    const dossier = requireFinalizedDossier(db, run.case_id);
    if (fingerprintLaunchDossier(dossier) !== launch.dossierFingerprint) {
      throw new ServiceError('conflict', 'The dossier changed while preparing the launch');
    }
    assertLaunchWithinGlobalBudget(db, cap);
    createChildren(db, runId, launch);
    updateRun(db, runId, { status: 'running', started_at: startedAt });
    setOwnerAndCap(db, runId, process.pid, cap);
  }).immediate();
}

function assertUnchangedLaunchSetup(current: Run, original: Run): void {
  if (
    current.case_id !== original.case_id ||
    current.procedure_id !== original.procedure_id ||
    current.procedure_version !== original.procedure_version ||
    current.n_runs !== original.n_runs ||
    current.axes_json !== original.axes_json ||
    current.profile_json !== original.profile_json ||
    current.cost_estimate_usd !== original.cost_estimate_usd ||
    current.cost_cap_usd !== original.cost_cap_usd
  ) {
    throw new ServiceError('conflict', 'The run setup changed while preparing the launch');
  }
}

function createChildren(db: Database.Database, runId: string, launch: ValidatedLaunch): void {
  const { run, cap, startedAt } = launch;
  replaceChildRuns(
    db,
    runId,
    Array.from({ length: run.n_runs }, (_, index) => ({
      id: `${runId}-${index + 1}`,
      case_id: run.case_id,
      procedure_id: run.procedure_id,
      procedure_version: run.procedure_version,
      axes_json: run.axes_json,
      started_at: startedAt,
      profile_json: launch.storedProfileJson,
      cost_estimate_usd: launch.storedCostEstimate,
      cost_cap_usd: cap,
      parent_run_id: runId,
    })),
  );
}
