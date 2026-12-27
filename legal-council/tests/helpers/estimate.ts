/**
 * Shared cost-estimate builder for CLI tests.  Replaces the ~14
 * inline `estimateCost({ … })` blocks with one parameterised helper
 * so the procedure/profile/dossier literals live in only one place.
 */

import type { CostEstimate } from '../../src/engine/cost-estimation.js';
import { estimateCost as _estimateCost } from '../../src/engine/cost-estimation.js';
import type {
  ProcedureDefinition,
  SimulationProfile,
  Axis,
  Dossier,
} from '../../src/types/engine.js';

/** Minimal procedure skeleton. */
export function makeProcedure(overrides: Partial<ProcedureDefinition> = {}): ProcedureDefinition {
  return {
    id: 'civil_ordinary',
    version: 2,
    label_it: 'Rito ordinario',
    roles: [],
    phases: [
      {
        id: 'p1',
        ref: 'art. 165',
        medium: 'written',
        turns: [
          { actor: 'attore', act: 'iscrizione_ruolo', when: undefined },
          { actor: 'convenuto', act: 'costituzione', when: undefined },
        ],
      },
      {
        id: 'p2',
        ref: 'art. 183',
        medium: 'oral',
        turns: [{ actor: 'giudice', act: 'ordinanza_prove', when: undefined }],
      },
      {
        id: 'p3',
        ref: 'art. 281',
        medium: 'ruling',
        turns: [{ actor: 'giudice', act: 'sentenza', when: undefined }],
      },
    ],
    outcome: { raw: 'Sentenza_civile' },
    ...overrides,
  };
}

/** Default full / both / referee / standard profile. */
export function makeProfile(overrides: Partial<SimulationProfile> = {}): SimulationProfile {
  return {
    fidelity: 'full',
    medium: 'both',
    judge_role: 'referee',
    evidence_contest: false,
    length: 'standard',
    ...overrides,
  };
}

/** Minimal dossier placeholder. */
export function makeDossier(overrides: Partial<Dossier> = {}): Dossier {
  return {
    id: 'dossier-1',
    case_id: 'case-1',
    finalized: false,
    facts: 'Fatti.',
    issues: 'Issues.',
    timeline: 'Timeline.',
    ...overrides,
  };
}

/** Build a cost estimate with sane defaults + overrides. */
export function costEstimate(
  overrides: Partial<CostEstimate> & {
    procedure?: Partial<ProcedureDefinition>;
    profile?: Partial<SimulationProfile>;
    dossier?: Partial<Dossier>;
    axes?: Axis[];
    n_runs?: number;
    modelId?: string;
    maxTokens?: number;
  } = {},
): CostEstimate {
  return _estimateCost({
    procedure: makeProcedure(overrides.procedure),
    profile: makeProfile(overrides.profile),
    dossier: makeDossier(overrides.dossier),
    axes: overrides.axes ?? [],
    n_runs: overrides.n_runs ?? 1,
    modelId: overrides.modelId,
    maxOutputTokens: overrides.maxTokens,
  });
}
