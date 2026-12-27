/** Legacy in-process launch runner used by engine service tests, not by production startLaunch. */

import type Database from 'better-sqlite3';
import { getDossierByCaseId } from '../db/dossier.js';
import { refreshHeartbeat } from '../db/runs.js';
import { createRunStore } from '../db/run-store.js';
import type { RunStatus } from '../db/types.js';
import { RunOrchestrator } from '../engine/run-orchestrator.js';
import type { AgentProvider } from '../engine/providers/types.js';
import type { ProgressEvent, RunConfig, RunResult } from '../types/engine.js';
import { DEFAULT_PROFILE } from '../run-defaults.js';
import { DEFAULT_MAX_CONCURRENCY } from './run-setup.js';
import { finishLaunch, sanitiseMessage, type LaunchOutcome } from './run-finish.js';
import type { ValidatedLaunch } from './run-launch.js';
import { ServiceError } from './errors.js';
import type { LaunchHandle, LaunchOptions } from './run-spawn.js';

export interface LegacyLaunchOptions extends LaunchOptions {
  maxConcurrency?: number;
}

/** Step 3. Starts the orchestrator in the background and registers the launch. */
export function spawnRun(
  db: Database.Database,
  runId: string,
  launch: ValidatedLaunch,
  options: LegacyLaunchOptions,
): LaunchHandle {
  if (launch.registry.isClosing || launch.registry.has(runId)) {
    throw new ServiceError('conflict', 'Run is already active or the registry is shutting down');
  }
  if (runId !== launch.run.id) {
    throw new ServiceError('conflict', 'The validated launch does not match the requested run');
  }
  const orchestrator = buildOrchestrator(db, runId, launch, options);
  let begin!: () => void;
  let stopRequested = false;
  const stop = () => {
    stopRequested = true;
    orchestrator.stopGracefully();
  };
  const ready = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const done = ready
    .then(() => {
      const running = orchestrator.run(runConfig(launch));
      if (stopRequested) orchestrator.stopGracefully();
      return running;
    })
    .then((results) => settleRun(db, runId, orchestrator, results))
    .catch((err: unknown) => finishLaunch(db, runId, 'errored', [], sanitiseMessage(err)))
    .finally(() => {
      launch.registry.unregister(runId, done);
      orchestrator.shutdown();
    });
  if (
    !launch.registry.register(runId, {
      stopGracefully: stop,
      done,
    })
  ) {
    orchestrator.shutdown();
    throw new ServiceError('conflict', 'Run is already active or the registry is shutting down');
  }
  begin();
  return { runId, done, stop };
}

function runConfig(launch: ValidatedLaunch): RunConfig {
  const { run, procedure, profile, axes, cap, startedAt } = launch;
  return {
    id: run.id,
    case_id: run.case_id,
    procedure_id: procedure.id,
    procedure_version: procedure.version,
    n_runs: run.n_runs,
    profile: { ...DEFAULT_PROFILE, ...profile },
    axes: axes as RunConfig['axes'],
    name: `${procedure.id}-${run.id.slice(-8)}`,
    cost_estimate_usd: launch.storedCostEstimate,
    cost_cap_usd: cap,
    status: 'running',
    started_at: startedAt,
    completed_at: null,
    total_spend_usd: 0,
  };
}

function buildOrchestrator(
  db: Database.Database,
  runId: string,
  launch: ValidatedLaunch,
  options: LegacyLaunchOptions,
): RunOrchestrator {
  const { procedure, cap, provider } = launch;
  // Progress from the engine refreshes the heartbeat. A hung engine stops reporting and goes stale.
  const beat = () => refreshHeartbeat(db, runId);
  beat();
  const config = {
    store: createRunStore(db),
    provider: provider as AgentProvider,
    maxConcurrency: options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY,
    costCapUsd: cap,
    // Cost events carry the model name, not the provider label.
    model: provider.getName().includes('/')
      ? provider.getName().slice(provider.getName().lastIndexOf('/') + 1)
      : provider.getName(),
    onProgress: (event: ProgressEvent) => {
      beat();
      options.onProgress?.(event);
    },
    onCost: options.onCost,
    // The procedure validated above, so every sub-run uses that version without re-reading the files.
    loadProcedure: (procedureId: string) => (procedureId === procedure.id ? procedure : undefined),
    loadDossier: (caseId: string) => {
      const dossier = getDossierByCaseId(db, caseId);
      return dossier
        ? {
            id: dossier.id,
            case_id: dossier.case_id,
            facts: dossier.facts,
            issues: dossier.issues,
            timeline: dossier.timeline,
            finalized: dossier.finalized,
          }
        : undefined;
    },
  };
  return new RunOrchestrator(config);
}

/** Persist a finished engine run: its status comes from the results and the orchestrator flags. */
function settleRun(
  db: Database.Database,
  runId: string,
  orchestrator: RunOrchestrator,
  results: RunResult[],
): LaunchOutcome {
  // Failure is a status, not the truthiness of the (possibly empty) message.
  const failed = results.filter((r) => r.status === 'errored');
  const status: RunStatus =
    failed.length > 0
      ? 'errored'
      : orchestrator.stopped
        ? 'stopped'
        : orchestrator.stoppedAtCap
          ? 'stopped_at_cap'
          : 'completed';
  const message =
    failed.length > 0 ? failed.map((r) => `${r.run_id}: ${r.error}`).join('; ') : null;
  return finishLaunch(db, runId, status, results, message);
}
