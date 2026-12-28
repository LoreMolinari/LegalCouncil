// Wire types for the local Legal Council API (docs/api-v1.md). Each type names the server source
// it mirrors; api.parity.test.ts pins the runtime lists against those sources.
import { ApiError } from './api-error';

// ─── Types (mirror the server) ─────────────────────────────────

/** src/types/domain.ts PROCEDURE_TYPES. */
export type ProcedureType = 'civil' | 'penal';

/** src/types/domain.ts CASE_ROLES: the only roles the server accepts for a case. */
export const CASE_ROLES = [
  'attore',
  'attore_civile',
  'resistente',
  'difesa',
  'pubblico_accusato',
  'parte_civile',
] as const;
export type Role = (typeof CASE_ROLES)[number];

/** services/cases.ts ROLES_BY_PROCEDURE_TYPE: the roles a case of each procedure type accepts. */
export const ROLES_BY_PROCEDURE: Readonly<Record<ProcedureType, readonly Role[]>> = {
  civil: ['attore', 'attore_civile', 'resistente'],
  penal: ['difesa', 'pubblico_accusato', 'parte_civile'],
};

/** src/types/domain.ts DOCUMENT_SIDES. */
export type Side = 'attore' | 'convenuto' | 'difesa' | 'pm' | 'parte_civile' | 'sistema';

/** core/extractor/classification.ts SIDES_BY_PROCEDURE: the document sides each type accepts. */
export const SIDES_BY_PROCEDURE: Readonly<Record<ProcedureType, readonly Side[]>> = {
  civil: ['attore', 'convenuto', 'sistema'],
  penal: ['difesa', 'pm', 'parte_civile', 'sistema'],
};

/** src/types/domain.ts DOCUMENT_CLASSIFICATIONS. */
export type Classification =
  'claim' | 'defense' | 'evidence' | 'submission' | 'testimony' | 'other';

/** src/types/domain.ts RUN_STATUS_VALUES (the run state machine). */
export const RUN_STATUS_VALUES = [
  'pending',
  'running',
  'completed',
  'stopped_at_cap',
  'stopped',
  'errored',
] as const;
export type RunStatus = (typeof RUN_STATUS_VALUES)[number];

/** src/types/domain.ts NORMALIZED_OUTCOMES. */
type NormalizedOutcome = 'favourable' | 'partial' | 'unfavourable' | 'not_applicable';

/** src/types/domain.ts EXPORT_FORMATS, implemented by services/run-export.ts. */
export const EXPORT_FORMATS = ['json', 'ndjson', 'md', 'txt', 'pdf'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];
export type TextExportFormat = Exclude<ExportFormat, 'pdf'>;
export type ReportLanguage = 'it' | 'en';

/** services/credentials.ts LAUNCH_PROVIDERS: providers a run can use. */
export const RUN_PROVIDERS = ['openai', 'anthropic', 'litellm', 'mock'] as const;
export type RunProvider = (typeof RUN_PROVIDERS)[number];
export const isRunProvider = (value: string): value is RunProvider =>
  (RUN_PROVIDERS as readonly string[]).includes(value);

/** Launch refused because the running simulations plus this run would exceed global_budget_usd (409 budget_exceeded). */
export const isBudgetRefusal = (error: unknown): boolean =>
  error instanceof ApiError && error.status === 409 && error.code === 'budget_exceeded';

const TERMINAL_RUN_STATUSES: readonly RunStatus[] = [
  'completed',
  'stopped_at_cap',
  'stopped',
  'errored',
];
export const isTerminalRunStatus = (status: RunStatus): boolean =>
  TERMINAL_RUN_STATUSES.includes(status);

/** routes.ts GET /health. */
export interface Health {
  status: string;
  api_version: string;
  schema_version: number;
  version: string;
}

/** core/procedures/types.ts ProcedureListEntry (GET /procedures). */
export interface Procedure {
  id: string;
  /** The case procedure type the procedure applies to. */
  type?: ProcedureType;
  version: number;
  label_it: string;
  /** Absent when the procedure has no applicability rule or law reference. */
  applies_if?: string;
  law_basis?: string;
  roles_count: number;
  phases_count: number;
}

/** workspace.ts toCase / db Case. */
export interface Case {
  id: string;
  /** Optional display name (max 120 characters). Null when not set. */
  name: string | null;
  procedure_type: ProcedureType;
  role: Role;
  proceeding_start_date: string;
  dossier_finalized: boolean;
  created_at: string;
  updated_at: string;
}

export interface CreateCaseInput {
  id?: string;
  name?: string;
  procedure_type: ProcedureType;
  role: Role;
  proceeding_start_date: string;
}

/** workspace.ts DocumentView. */
export interface DocumentView {
  id: string;
  case_id: string;
  filename: string;
  side: Side;
  classification: Classification;
  size_bytes: number;
  created_at: string;
}

/** documents.ts UploadedDocumentView: what an upload returns. */
export interface UploadedDocument extends DocumentView {
  warnings: 'possibly_invisible_text'[];
}

export interface DocumentPatch {
  side?: Side;
  classification?: Classification;
}

/** workspace.ts DossierView. */
export interface Dossier {
  case_id: string;
  facts: string;
  issues: string;
  timeline: string;
  finalized: boolean;
  updated_at: string;
}

export interface DossierPatch {
  facts?: string;
  issues?: string;
  timeline?: string;
}

export type DossierDraftBody =
  | { mode: 'local' }
  | {
      mode: 'ai';
      provider_disclosure_confirmed: true;
      expected_provider: string;
      expected_base_url: string;
      expected_model: string;
    };

/** types/engine.ts RoleKind. */
export type RoleKind = 'party_counsel' | 'judge' | 'prosecutor' | 'party' | 'expert' | 'witness';

/** core/seats.ts Seat: parent-level seat metadata of a run. */
export interface Seat {
  /** The stored actor string. */
  id: string;
  /** The procedure role kind, or 'unknown' for an actor the procedure does not define. */
  kind: RoleKind | 'unknown';
  optional: boolean;
  /** Sub-runs with at least one recorded entry from this actor. */
  sub_run_ids: string[];
}

/** services/run-reads.ts RunView. Costs are always numbers (0 when unknown). */
export interface RunView {
  id: string;
  case_id: string;
  procedure_id: string;
  n_runs: number;
  status: RunStatus;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  cost_estimate_usd: number;
  cost_cap_usd: number;
  error_message: string | null;
  active_in_this_process: boolean;
  /** Spend so far in USD. Updates while the run is active. */
  spend_usd: number;
  /** Seat projection: non-optional roles, observed optional roles, observed unknown actors. */
  seats: Seat[];
}

export interface RunRequestBody {
  procedure_id: string;
  n_runs: number;
  cost_cap_usd?: number;
}

/** services/run-coordinator.ts RunEstimate (POST /runs/estimate). */
export interface CostEstimate {
  cost_estimate_usd: number;
  cost_per_run_usd: number;
  suggested_cap_usd: number;
  n_runs: number;
  /** Per role, across all simulated runs. */
  breakdown: Array<{ role: string; cost_usd: number; turns: number }>;
  /** Model whose prices the estimate uses; null when no model is selected (rough default prices). */
  priced_model: string | null;
}

/** services/run-reads.ts OutcomeView. */
export interface Outcome {
  id: string;
  procedure_id: string;
  normalized_outcome: NormalizedOutcome;
  fatti: string;
  diritto: string;
  motivazione: string;
  dispositivo: string;
  penal_part: PenalPart | null;
  total_spend_usd: number;
  /** Always true for outcomes produced by the engine. The UI refuses to show anything else. */
  labelled_simulata: boolean;
}

/** The engine's penal sentence part, stored as JSON (types/engine.ts Sentenza.penal_part). */
interface PenalPart {
  normalized: string;
  dispositivo: string;
}

/** services/run-reads.ts RunResults (GET /runs/:id/results). */
export interface RunResults {
  run: RunView;
  outcomes: Outcome[];
  transcript_count: number;
  total_spend_usd: number;
}

/** services/run-reads.ts TranscriptEntry: one written turn of a run or one of its sub-runs. */
export interface TranscriptEntry {
  id: string;
  run_id: string;
  /** Position in the run's transcript (the server field is `sequence`). */
  sequence: number;
  actor: string;
  act_type: string;
  content: string;
  is_ai_generated: boolean;
  phase_id: string;
  turn_act: string;
  timestamp: string;
  /** Seat identity: equals `actor`. */
  seat: string;
}

/** Offset page (GET /runs/:id/transcript?offset=). */
export interface TranscriptPage {
  entries: TranscriptEntry[];
  total: number;
  limit: number;
  offset: number;
}

/** Entries written after a cursor, in write order (GET /runs/:id/transcript?after=). Pass `next_after` back to continue. */
export interface TranscriptFeed {
  entries: TranscriptEntry[];
  total: number;
  limit: number;
  next_after: number;
}

export interface RunComparison {
  left: RunResults;
  right: RunResults;
}

/** services/workspace.ts InsightView. */
export interface InsightView {
  id: string;
  case_id: string;
  run_ids: string[];
  /** Parsed JSON. Rows written by older versions may hold other shapes; the panel renders what it finds. */
  strengths: unknown;
  weaknesses: unknown;
  actionable_points: unknown;
  generated_at: string;
}

export interface InsightsResponse {
  insights: InsightView;
}

/** services/settings.ts effectiveConfig: every value is a string on the wire. */
export interface SettingsConfig {
  default_provider: string;
  default_model: string;
  /** LiteLLM proxy URL; used when default_provider is 'litellm'. */
  litellm_base_url: string;
  cost_cap_multiplier: string;
  /** Upper bound on the summed caps of running simulations (USD, > 0, max 10000). */
  global_budget_usd: string;
}

/** PUT /settings accepts strings or numbers per key; the server validates and stores both alike. */
export type SettingsPatch = Partial<Record<keyof SettingsConfig, string | number>>;

type ConfigSource = 'environment' | 'stored' | 'default';

/** services/credentials.ts ProviderStatus. `source` is never the key itself. */
export interface ProviderStatus {
  id: string;
  key_configured: boolean;
  source: 'environment' | 'keychain' | 'none';
}

/** services/settings.ts settingsView (GET /settings). */
export interface SettingsView {
  config: SettingsConfig;
  config_sources: Record<string, ConfigSource>;
  providers: ProviderStatus[];
  disclaimer_acknowledged: boolean;
  /** services/settings.ts effectiveDraftingModel: the model AI drafting calls (`mock` for mock). */
  drafting_model: string;
  /** The address to use instead when the LiteLLM proxy URL uses `localhost`; otherwise null. */
  litellm_base_url_suggestion: string | null;
}
