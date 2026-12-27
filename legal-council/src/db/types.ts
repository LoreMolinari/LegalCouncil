/**
 * Type definitions for the Legal Council SQLite data model.
 * Mirrors the spec Section 6.2 table definitions.
 *
 * Vocabularies are canonicalised in src/types/domain.ts; re-exported here
 * so no import site (tests, services, core) needs to change.
 */

// Types used in interface definitions below (isolatedModules requires local import).
import type {
  CaseRole,
  DocumentClassification,
  DocumentSide,
  ProcedureType,
  RunStatus,
  ActType,
} from '../types/domain.js';

// ─── Enums / literal types (re-exported from domain.ts) ───────────────────────

export type {
  ProcedureType,
  CaseRole,
  DocumentClassification,
  DocumentSide,
  RunStatus,
  ActType,
  NormalizedOutcome,
  RunOutcomeLabel,
  ConfidenceLevel,
} from '../types/domain.js';

// ─── Entity interfaces ───────────────────────────────────────────────────────

/**
 * cases — one row per legal case.
 */
export interface Case {
  id: string;
  procedure_type: ProcedureType;
  role: CaseRole;
  proceeding_start_date: string; // ISO date YYYY-MM-DD
  /** Derived from the case's dossier row (`dossier.finalized`); not stored on `cases`. */
  dossier_finalized: boolean;
  /** Optional display name (schema v3). */
  name?: string | null;
  created_at: string; // ISO datetime
  updated_at: string; // ISO datetime
}

/**
 * documents — uploaded case files (paths only).
 */
export interface Document {
  id: string;
  case_id: string;
  file_path: string;
  side: DocumentSide;
  classification: DocumentClassification;
  size_bytes: number;
  created_at: string; // ISO datetime
}

/**
 * dossier — one per case. AI-extracted, user-reviewed draft.
 */
export interface Dossier {
  id: string;
  case_id: string;
  facts: string; // Markdown or plain text
  issues: string;
  timeline: string;
  finalized: boolean;
  created_at: string;
  updated_at: string;
}

/**
 * runs — one execution batch of the simulated process.
 *
 * This type is the honest row shape: every column that the coordinator,
 * run-reads, or any production caller reads is represented here.
 * Local row patches and cast families that widened the type are deleted.
 */
export interface Run {
  id: string;
  case_id: string;
  procedure_id: string;
  procedure_version: string;
  n_runs: number;
  axes_json: string; // JSON string of axis config
  status: RunStatus;
  started_at: string | null;
  completed_at: string | null;
  /** Set on simulated sub-runs ('<run>-<n>'); null on user-visible runs. */
  parent_run_id?: string | null;
  created_at: string;
  /** JSON-encoded simulation profile. */
  profile_json: string;
  /** Estimated total cost for the run, in USD. */
  cost_estimate_usd: number;
  /** Hard spend cap enforced on the run, in USD. */
  cost_cap_usd: number;
  /** Error message from a failed run; null when the run completed successfully. */
  error_message: string | null;
  /** PID of the process that launched this run (for crash recovery). */
  owner_pid: number | null;
  /** Last heartbeat timestamp (for crash recovery). */
  heartbeat_at: string | null;
}

/**
 * transcripts — append-only log per run.
 */
export interface Transcript {
  id: string;
  run_id: string;
  sequence_number: number;
  actor: string;
  act_type: ActType;
  content: string;
  is_ai_generated: boolean;
  phase_id: string;
  turn_act: string;
  timestamp: string;
  created_at: string;
}

/**
 * api_keys — hash-only storage; real keys in OS keychain.
 */
export interface ApiKey {
  id: string;
  provider: string; // e.g. "openai", "anthropic"
  key_hash: string; // SHA-256 or similar
  label: string | null; // optional human label
  created_at: string;
}

/**
 * insights — aggregated analysis across runs.
 */
export interface Insight {
  id: string;
  case_id: string;
  run_ids: string[]; // JSON array stored as TEXT in DB
  strengths: string;
  weaknesses: string;
  /** The JSON the caller stored, decoded (normally an array); the raw text when the column is not JSON. */
  actionable_points: unknown;
  generated_at: string;
}

// ─── Parameter types for CRUD ────────────────────────────────────────────────

export type CaseInsert = {
  id?: string;
  procedure_type: ProcedureType;
  role: CaseRole;
  proceeding_start_date: string;
};

export type DocumentInsert = {
  id?: string;
  case_id: string;
  file_path: string;
  side: DocumentSide;
  classification: DocumentClassification;
  size_bytes: number;
};

export type DossierInsert = {
  id?: string;
  case_id: string;
  facts: string;
  issues: string;
  timeline: string;
};

export type RunInsert = {
  id?: string;
  case_id: string;
  procedure_id: string;
  procedure_version: string;
  n_runs: number;
  axes_json: string;
  pending?: Pick<Run, 'profile_json' | 'cost_estimate_usd' | 'cost_cap_usd'>;
};

export type ApiKeyInsert = { id?: string; provider: string; key_hash: string } & { label?: string };

/** actionable_points: a string is stored as-is (already JSON); an array is JSON-encoded once. */
export type InsightInsert = Pick<Insight, 'id' | 'case_id' | 'strengths' | 'weaknesses'> & {
  run_ids?: string[];
  actionable_points?: string | readonly unknown[];
};

/** actionable_points: a string is stored as-is (already JSON); an array is JSON-encoded once. */
export type InsightUpdate = Partial<Pick<Insight, 'run_ids' | 'strengths' | 'weaknesses'>> & {
  actionable_points?: string | readonly unknown[];
};

/** Every column of a freshly generated insight. The text columns hold JSON the caller encoded. */
export interface InsightContent {
  run_ids: string[];
  strengths: string;
  weaknesses: string;
  actionable_points: string;
}

// ─── Update types ────────────────────────────────────────────────────────────

export type CaseUpdate = Partial<Pick<Case, 'procedure_type' | 'role' | 'proceeding_start_date'>>;

export type DossierUpdate = Partial<Pick<Dossier, 'facts' | 'issues' | 'timeline' | 'finalized'>>;

export type RunUpdate = Partial<
  Pick<
    Run,
    | 'status'
    | 'started_at'
    | 'completed_at'
    | 'axes_json'
    | 'profile_json'
    | 'cost_estimate_usd'
    | 'cost_cap_usd'
    | 'error_message'
    | 'owner_pid'
    | 'heartbeat_at'
  >
>;
