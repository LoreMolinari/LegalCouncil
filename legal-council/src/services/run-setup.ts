/**
 * Pure setup helpers shared by run estimation/launch and run reads, so neither has to take them
 * from the other. Run activity is supplied through the launch registry.
 *
 * Nothing in this module touches the database or a provider.
 */

import { loadBundledProcedures, procedureForProfile } from '../engine/procedure-loader.js';
import { deriveAxesFromDossier } from '../engine/axis-derivation.js';
import type { ProcedureDefinition, SimulationProfile } from '../types/engine.js';
import { ServiceError } from './errors.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import type { RunSnapshot } from '../types/run-store.js';
import { validateProcedures } from '../core/procedures/validator.js';

/**
 * Runtime defaults re-exported from the canonical run-defaults module.
 * Importers that only need constants (not profile type-checking) should
 * prefer the re-exported names here so they stay consistent.
 */
export {
  DEFAULT_RUN_COUNT,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MAX_OUTPUT_TOKENS,
  MAX_RUNS_PER_SIMULATION,
  MAX_COST_CAP_USD,
} from '../run-defaults.js';

// Re-import for use inside parseProfile (re-export syntax doesn't create a local binding).
import { DEFAULT_PROFILE, MAX_COST_CAP_USD, MAX_RUNS_PER_SIMULATION } from '../run-defaults.js';

// ─── Profile validation ───────────────────────────────────────────────────────

const FIDELITIES = ['full', 'compressed'];
const MEDIUMS = ['written', 'oral', 'both'];
const JUDGE_ROLES = ['referee', 'active'];
const LENGTHS = ['concise', 'standard', 'detailed'];

/** Axes as derived from a dossier (or supplied by the caller). Plain data. */
export type Axes = ReturnType<typeof deriveAxesFromDossier>;

/** What a caller asks for when it creates or estimates a run. */
export interface RunSetup {
  procedureId: string;
  nRuns: number;
  profile?: Partial<SimulationProfile>;
  axes?: Axes;
  capUsd?: number;
}

const PROFILE_KEYS = ['fidelity', 'medium', 'judge_role', 'evidence_contest', 'length'];
const AXIS_KINDS = ['judge', 'opposing', 'procedural'];
const AXIS_TEXT_FIELDS = ['derived_value', 'label', 'effective_value', 'prompt_fragment'] as const;

export function parseProfile(
  input: Partial<Record<keyof SimulationProfile, unknown>> | undefined,
): SimulationProfile {
  if (input !== undefined && (typeof input !== 'object' || input === null || Array.isArray(input)))
    throw new ServiceError('validation', 'profile must be an object');
  const unknownKeys = Object.keys(input ?? {}).filter((key) => !PROFILE_KEYS.includes(key));
  if (unknownKeys.length > 0) {
    throw new ServiceError(
      'validation',
      `Unknown profile field(s): ${unknownKeys.join(', ')}. Valid: ${PROFILE_KEYS.join(', ')}`,
    );
  }
  const profile = { ...DEFAULT_PROFILE, ...(input ?? {}) } as SimulationProfile;
  if (!FIDELITIES.includes(profile.fidelity))
    throw new ServiceError('validation', `fidelity must be one of: ${FIDELITIES.join(', ')}`);
  if (!MEDIUMS.includes(profile.medium))
    throw new ServiceError('validation', `medium must be one of: ${MEDIUMS.join(', ')}`);
  if (!JUDGE_ROLES.includes(profile.judge_role))
    throw new ServiceError('validation', `judge_role must be one of: ${JUDGE_ROLES.join(', ')}`);
  if (!LENGTHS.includes(profile.length))
    throw new ServiceError('validation', `length must be one of: ${LENGTHS.join(', ')}`);
  if (typeof profile.evidence_contest !== 'boolean')
    throw new ServiceError('validation', 'evidence_contest must be a boolean');
  return profile;
}

const AXIS_KEYS = ['kind', ...AXIS_TEXT_FIELDS, 'user_override'];
/** The longest text a new run accepts per axis field; derived axes stay well inside it. */
const AXIS_TEXT_LIMITS: Record<(typeof AXIS_TEXT_FIELDS)[number], number> = {
  derived_value: 200,
  label: 200,
  effective_value: 200,
  prompt_fragment: 2_000,
};

/**
 * Each supplied axis must be a complete Axis with exactly its documented fields, one axis per
 * kind: the run engine reads every field and the launch refuses anything else. New setups also
 * limit each text; a stored run keeps the text it was created with.
 */
export function validateAxes(axes: unknown, limitText = true): void {
  if (axes === undefined) return;
  if (!Array.isArray(axes)) throw new ServiceError('validation', 'axes must be an array');
  const kinds = new Set<unknown>();
  axes.forEach((axis: unknown, index) => {
    const problem = `axes[${index}] must be an object with exactly kind (${AXIS_KINDS.join(', ')}, each kind once), ${AXIS_TEXT_FIELDS.join(', ')} as strings and user_override as a boolean`;
    if (typeof axis !== 'object' || axis === null || Array.isArray(axis))
      throw new ServiceError('validation', problem);
    const fields = axis as Record<string, unknown>;
    const keys = Object.keys(fields);
    if (
      keys.length !== AXIS_KEYS.length ||
      keys.some((key) => !AXIS_KEYS.includes(key)) ||
      !AXIS_KINDS.includes(fields.kind as string) ||
      kinds.has(fields.kind) ||
      typeof fields.user_override !== 'boolean' ||
      AXIS_TEXT_FIELDS.some((name) => typeof fields[name] !== 'string')
    )
      throw new ServiceError('validation', problem);
    kinds.add(fields.kind);
    if (!limitText) return;
    for (const name of AXIS_TEXT_FIELDS)
      if ((fields[name] as string).length > AXIS_TEXT_LIMITS[name])
        throw new ServiceError(
          'validation',
          `axes[${index}].${name} must be at most ${AXIS_TEXT_LIMITS[name]} characters`,
        );
  });
}

export function findProcedureForProfile(
  procedureId: string,
  profile: SimulationProfile,
): ProcedureDefinition {
  return procedureForProfile(findProcedure(procedureId), profile);
}

export function matchesRetainedProcedure(run: RunSnapshot): boolean {
  const bundled = findProcedure(run.root.procedure_id);
  const frozen = strictV2Encode(run.procedure).json;
  return (
    frozen === strictV2Encode(bundled).json ||
    frozen === strictV2Encode(procedureForProfile(bundled, run.root.profile)).json
  );
}

export function findProcedure(procedureId: string): ProcedureDefinition {
  const procedures = loadBundledProcedures();
  const checked = validateProcedures(procedures);
  if (!checked.valid) {
    const broken = Object.entries(checked.reports)
      .filter(([, report]) => !report.valid)
      .map(([id]) => id);
    throw new ServiceError(
      'precondition',
      `Bundled procedure definitions are invalid: ${broken.join(', ')}`,
    );
  }
  const procedure = procedures.find((p) => p.id === procedureId);
  if (!procedure) {
    throw new ServiceError(
      'validation',
      `Procedure not found: "${procedureId}". Available: ${procedures.map((p) => p.id).join(', ')}`,
    );
  }
  return procedure;
}

function isValidCap(capUsd: number): boolean {
  return Number.isFinite(capUsd) && capUsd > 0 && capUsd <= MAX_COST_CAP_USD;
}

function assertRequestedCap(capUsd: number): void {
  if (!isValidCap(capUsd))
    throw new ServiceError(
      'validation',
      `cost_cap_usd must be a positive number up to ${MAX_COST_CAP_USD}`,
    );
}

/**
 * The cap a pending run launches with: the requested one, or the stored one. The launch compares
 * the stored cap with the row again, which needs a finite number even when it is being replaced.
 */
export function resolveLaunchCap(runId: string, storedCapUsd: number, requested?: number): number {
  if (!Number.isFinite(storedCapUsd))
    throw new ServiceError(
      'precondition',
      `The stored cost cap of run ${runId} is not a finite number. Create the run again.`,
    );
  if (requested !== undefined) {
    assertRequestedCap(requested);
    return requested;
  }
  if (!isValidCap(storedCapUsd))
    throw new ServiceError(
      'precondition',
      `The stored cost cap of run ${runId} (${storedCapUsd} USD) is not valid: it must be positive and at most ${MAX_COST_CAP_USD}. Launch with a new cap (--cap <usd>, or cost_cap_usd in the launch request), or create the run again.`,
    );
  return storedCapUsd;
}

/**
 * The one validator for what a caller asks a run to be: run count, cost cap, axes and profile. Throws a
 * validation error before anything is written. Returns the profile with defaults applied.
 */
export function validateSetup(setup: RunSetup, stored = false): SimulationProfile {
  if (!Number.isInteger(setup.nRuns) || setup.nRuns < 1 || setup.nRuns > MAX_RUNS_PER_SIMULATION) {
    throw new ServiceError(
      'validation',
      `n_runs must be an integer between 1 and ${MAX_RUNS_PER_SIMULATION}`,
    );
  }
  if (setup.capUsd !== undefined) assertRequestedCap(setup.capUsd);
  validateAxes(setup.axes, !stored);
  return parseProfile(setup.profile);
}
