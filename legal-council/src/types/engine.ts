// ─── Procedure Definition Types ─────────────────────────────────────────────
// Types for procedure definitions (YAML/JSON data files) and runtime entities.

// Types used in interface definitions below (isolatedModules requires local import).
import type { RunStatus, ActType } from './domain.js';

// ── Role ─────────────────────────────────────────────────────────────────────

export type RoleKind = 'party_counsel' | 'judge' | 'prosecutor' | 'party' | 'expert' | 'witness';

export interface RoleDef {
  /** Unique identifier (e.g. "attore", "giudice", "pubblico_ministero") */
  id: string;
  /** What category of role this is */
  kind: RoleKind;
  /** Can the user pick this role for their side? */
  selectable: boolean;
  /** Whether this role is present only in some procedural contexts */
  optional?: boolean;
  /** Human-readable note (shown to user in CLI/GUI) */
  note?: string;
}

// ── Turn ─────────────────────────────────────────────────────────────────────

export interface TurnDef {
  /** One or more role ids that perform this turn */
  actor: string | string[];
  /** Short name for the act (e.g. "costituzione", "memoria", "sentenza") */
  act: string;
  /** Output schema reference for the act content */
  schema?: string;
  /** Condition that must be true in the simulation profile for this turn to fire */
  when?: string;
  /** If true, this turn may be skipped (system chooses not to invoke) */
  optional?: boolean;
  /** Guarantee ordering: "last" means this turn fires after all others in the phase */
  guarantee?: string;
  /** Human-readable note */
  note?: string;
}

// ── Phase ────────────────────────────────────────────────────────────────────

export type Medium = 'written' | 'oral' | 'ruling';
export type Fidelity = 'full' | 'compressed';

export interface TurnRoundDef {
  /** Days before the first hearing (T-minus) */
  t_minus_days: number;
  /** What happens in this round */
  content: string;
}

export interface PhaseDef {
  /** Unique identifier within the procedure */
  id: string;
  /** Legal reference (e.g. "art. 165", "artt. 183, 185") */
  ref?: string;
  /** How this phase is presented: written, oral, or ruling */
  medium: Medium;
  /** Which fidelity levels preserve this phase uncollapsed */
  fidelity?: Fidelity[];
  /** Turns executed sequentially within this phase */
  turns: TurnDef[];
  /** When true, all turns in this phase run simultaneously (not interleaved) */
  simultaneous?: true;
  /** For phases with T-minus rounds (e.g. memorie integrative) */
  rounds?: TurnRoundDef[];
  /** When fidelity is compressed, what happens instead */
  compressed?: string;
  /** If false, this phase's actions do not appear in the transcript */
  visible_in_transcript?: boolean;
}

// ── Outcome ──────────────────────────────────────────────────────────────────

export interface OutcomeDef {
  /** Schema name for the raw sentenza format */
  raw: string;
  /** Presentation sections shown to the user */
  presentation_sections?: string[];
  /** Possible dispositivo values */
  dispositivo?: string[] | { condanna: string[]; assoluzione: string[] };
  /** Normalized outcome categories relative to user role */
  normalized?: string[] | { penal_part: string[]; civil_part: string[] };
  /** For penal: separate penal and civil parts */
  civil_statuizioni?: string[];
}

// ── Procedure Definition ─────────────────────────────────────────────────────

export interface ProcedureDefinition {
  /** Stable unique id (e.g. "civil_ordinary", "penal_dibattimento") */
  id: string;
  /** Short procedure type (e.g. "civil", "penal"). Derived from id when loading. */
  type?: string;
  /** Semantic version */
  version: number;
  /** Italian label shown to user */
  label_it: string;
  /** Expression that must be true for this procedure to apply */
  applies_if?: string;
  /** Legal basis citation */
  law_basis?: string;
  /** Legal area hints for corpus retrieval */
  legal_areas_hint?: string[];
  /** Input type for this procedure (e.g. "fascicolo" for penal) */
  start_input?: string;
  /** Available roles */
  roles: RoleDef[];
  /** Ordered phases of the procedure */
  phases: PhaseDef[];
  /** How to interpret the end-of-procedure outcome */
  outcome: OutcomeDef;
}

// ── Simulation Profile ───────────────────────────────────────────────────────

export type ProfileMedium = 'written' | 'oral' | 'both';
export type JudgeRole = 'referee' | 'active';
export type Length = 'concise' | 'standard' | 'detailed';

export interface SimulationProfile {
  /** How many phases/turns to preserve vs collapse */
  fidelity: Fidelity;
  /** Which mediums to simulate */
  medium: ProfileMedium;
  /** Judge behaviour mode */
  judge_role: JudgeRole;
  /** Whether parties contest evidence admissibility/weight */
  evidence_contest: boolean;
  /** Target act length (cost lever) */
  length: Length;
}

// ── Dossier ──────────────────────────────────────────────────────────────────

export interface Dossier {
  id: string;
  case_id: string;
  facts: string;
  issues: string;
  timeline: string;
  finalized: boolean;
}

// ── Axis ─────────────────────────────────────────────────────────────────────

export type AxisKind = 'judge' | 'opposing' | 'procedural';

export interface Axis {
  kind: AxisKind;
  /** Auto-derived value */
  derived_value: string;
  /** Human-readable label (e.g. "Measured Judge") */
  label: string;
  /** Whether the user overrode the auto-derived value */
  user_override: boolean;
  /** Final value used in the run */
  effective_value: string;
  /** System prompt fragment for this axis */
  prompt_fragment: string;
}

// ── Run ──────────────────────────────────────────────────────────────────────

/** Re-exported from src/types/domain.ts to avoid duplication */
export type { RunStatus, ActType } from './domain.js';

export interface RunConfig {
  id: string;
  case_id: string;
  procedure_id: string;
  procedure_version: number;
  n_runs: number;
  profile: SimulationProfile;
  /** The three variation axes */
  axes: Axis[];
  /** Auto-named from axes */
  name: string;
  /** Pre-run cost estimate in USD */
  cost_estimate_usd: number;
  /** Hard spend cap in USD (default 1.5× estimate) */
  cost_cap_usd: number;
  status: RunStatus;
  started_at: string | null;
  completed_at: string | null;
  /** Current cumulative spend across all parallel runs */
  total_spend_usd: number;
}

// ── Transcript Entry ─────────────────────────────────────────────────────────

/** Alias for ActType from domain.ts; kept for backward compatibility */
export type TranscriptActType = ActType;

export interface TranscriptEntry {
  id: string;
  run_id: string;
  /** Append-only sequence number */
  sequence_number: number;
  /** Role id of the actor */
  actor: string;
  /** What kind of act this was */
  act_type: TranscriptActType;
  /** Content of the act */
  content: string;
  /** Whether this was AI-generated */
  is_ai_generated: boolean;
  /** Phase id this belongs to */
  phase_id: string;
  /** Turn act id */
  turn_act: string;
  /** ISO timestamp */
  timestamp: string;
}

// ── Cost Event ───────────────────────────────────────────────────────────────

export interface CostEvent {
  /** ISO timestamp */
  timestamp: string;
  /** Which provider produced this cost */
  provider: string;
  /** Model name */
  model: string;
  /** Cost in USD */
  cost_usd: number;
  /** Token counts */
  input_tokens?: number;
  output_tokens?: number;
  /** Total tokens */
  total_tokens?: number;
}

/** Progress observable by CLI and API clients while a simulation is running. */
export interface ProgressEvent {
  type:
    'phase_start' | 'turn_start' | 'turn_complete' | 'run_stopped' | 'run_errored' | 'cap_reached';
  run_id: string;
  phase_id?: string;
  turn_act?: string;
  sequence_number?: number;
  progress?: number;
  total_runs?: number;
  completed_runs?: number;
  current_spend?: number;
  cap?: number;
  /** Redacted error message on `run_errored` events. */
  error?: string;
}

// ── Run Result ───────────────────────────────────────────────────────────────

export interface Sentenza {
  run_id: string;
  procedure_id: string;
  /** Presentation sections */
  fatti: string;
  diritto: string;
  motivazione: string;
  /** The raw dispositivo text */
  dispositivo: string;
  /** Normalized outcome relative to user's role */
  normalized_outcome: string;
  /** Always labelled "simulata" */
  labelled_simulata: true;
  /** For penal: two-part outcome */
  penal_part?: {
    normalized: string;
    dispositivo: string;
  };
  civil_part?: {
    normalized: string;
    statuizioni: string;
  };
}

export interface RunResult {
  run_id: string;
  transcript: TranscriptEntry[];
  sentenza: Sentenza;
  /** All cost events during this run */
  cost_events: CostEvent[];
  total_spend_usd: number;
  total_tokens?: number;
  /** Set when the run failed; the sentenza is then a placeholder. */
  error?: string;
  /** How this sub-run ended. Sub-runs of one launch can end differently. */
  status?: Extract<RunStatus, 'completed' | 'stopped' | 'stopped_at_cap' | 'errored'>;
}
