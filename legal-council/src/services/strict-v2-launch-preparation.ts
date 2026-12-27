import type Database from 'better-sqlite3';
import { getDossierByCaseId } from '../db/dossier.js';
import { createMachineState } from '../engine/state-machine.js';
import { validateStrictV2Initial } from '../engine/strict-v2-initial-validator.js';
import { save } from '../engine/strict-worker-state.js';
import type { RunConfig } from '../types/engine.js';
import type { ChildCheckpoint, ProviderSnapshot } from '../types/run-store.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import type { StrictV2Snapshot } from '../types/strict-v2-history.js';
import { DEFAULT_PROFILE } from '../run-defaults.js';
import { ServiceError } from './errors.js';
import { MAX_COST_CAP_USD } from './run-setup.js';
import type { ValidatedLaunch } from './run-launch.js';
import { fingerprintLaunchDossier } from './launch-dossier.js';

interface StrictV2PreparedLaunch {
  snapshot: StrictV2Snapshot;
  checkpoints: ChildCheckpoint[];
  expectedStoredCapUsd: number;
}

/**
 * Build diagnostic initial evidence from a validated launch and the currently finalized dossier.
 * This neither reserves budget nor proves that the setup is still current at commit time.
 * The bootstrap primitive must recheck every mutable input under its write lock.
 */
function assertCompatibleLaunch(launch: ValidatedLaunch): void {
  const { run, procedure, cap } = launch;
  if (
    run.status !== 'pending' ||
    run.parent_run_id !== null ||
    run.procedure_id !== procedure.id ||
    run.procedure_version !== String(procedure.version) ||
    !Number.isFinite(cap) ||
    cap <= 0 ||
    cap > MAX_COST_CAP_USD ||
    run.cost_estimate_usd !== launch.storedCostEstimate ||
    run.profile_json !== launch.storedProfileJson ||
    strictV2Encode(JSON.parse(run.profile_json)).json !==
      strictV2Encode({ ...DEFAULT_PROFILE, ...launch.profile }).json ||
    strictV2Encode(JSON.parse(run.axes_json)).json !== strictV2Encode(launch.axes).json
  ) {
    throw new ServiceError('precondition', 'Strict v2 initial launch setup is incompatible');
  }
}

function initialRoot(launch: ValidatedLaunch): RunConfig {
  const { run, procedure, cap } = launch;
  return {
    id: run.id,
    case_id: run.case_id,
    procedure_id: procedure.id,
    procedure_version: procedure.version,
    n_runs: run.n_runs,
    profile: { ...DEFAULT_PROFILE, ...launch.profile },
    axes: launch.axes as RunConfig['axes'],
    name: `${procedure.id}-${run.id.slice(-8)}`,
    cost_estimate_usd: launch.storedCostEstimate,
    cost_cap_usd: cap,
    status: 'running',
    started_at: launch.startedAt,
    completed_at: null,
    total_spend_usd: 0,
  };
}

function initialSnapshot(
  launch: ValidatedLaunch,
  dossier: NonNullable<ReturnType<typeof getDossierByCaseId>>,
  provider: ProviderSnapshot,
  pricing: StrictV2Snapshot['pricing'],
): StrictV2Snapshot {
  const root = initialRoot(launch);
  return {
    protocol: 2,
    origin: 'strict-initial-launch',
    engineRevision: 'strict-worker-v1',
    pricing,
    run: {
      version: 1,
      engineRevision: 'strict-worker-v1',
      root,
      children: Array.from({ length: launch.run.n_runs }, (_, index) => ({
        ...root,
        id: `${launch.run.id}-${index + 1}`,
      })),
      procedure: launch.procedure,
      dossier: {
        id: dossier.id,
        case_id: dossier.case_id,
        facts: dossier.facts,
        issues: dossier.issues,
        timeline: dossier.timeline,
        finalized: dossier.finalized,
      },
      provider,
      pricing,
    },
  };
}

function initialCheckpoints(snapshot: StrictV2Snapshot): ChildCheckpoint[] {
  return snapshot.run.children.map((child): ChildCheckpoint => {
    const machine = createMachineState(snapshot.run.procedure, child.profile, child.axes);
    machine.status = 'running';
    return {
      version: 1,
      childId: child.id,
      revision: 1,
      machine: save(machine, 0),
      openTurn: null,
      terminal: null,
    };
  });
}

export function prepareStrictV2MockLaunch(
  db: Database.Database,
  launch: ValidatedLaunch,
): StrictV2PreparedLaunch {
  return prepareStrictV2InitialLaunch(
    db,
    launch,
    {
      provider: 'mock',
      baseUrl: '',
      model: 'mock',
      maxTokens: 4096,
      maxTokensField: 'max_tokens',
      temperature: null,
      stream: false,
      streamUsage: false,
      timeoutMs: 600000,
      extraBody: {},
      credentialScope: '',
    },
    { version: 'token-v1', inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
  );
}

/** Structural preparation only; callers must establish provider and pricing provenance. */
export function prepareStrictV2InitialLaunch(
  db: Database.Database,
  launch: ValidatedLaunch,
  provider: ProviderSnapshot,
  pricing: StrictV2Snapshot['pricing'],
): StrictV2PreparedLaunch {
  assertCompatibleLaunch(launch);
  const dossier = getDossierByCaseId(db, launch.run.case_id);
  if (!dossier?.finalized)
    throw new ServiceError('precondition', 'Strict v2 requires a finalized dossier');
  if (fingerprintLaunchDossier(dossier) !== launch.dossierFingerprint)
    throw new ServiceError('conflict', 'The dossier changed while preparing the launch');
  const snapshot = initialSnapshot(launch, dossier, provider, pricing);
  const checkpoints = initialCheckpoints(snapshot);
  validateStrictV2Initial(snapshot, checkpoints);
  const detached = JSON.parse(
    strictV2Encode({ snapshot, checkpoints, expectedStoredCapUsd: launch.run.cost_cap_usd }).json,
  ) as StrictV2PreparedLaunch;
  validateStrictV2Initial(detached.snapshot, detached.checkpoints);
  return detached;
}
