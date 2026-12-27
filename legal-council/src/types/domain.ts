/**
 * Domain vocabulary — the single source of truth for legal-council's
 * procedure types, case roles, document sides/classifications, run states,
 * outcomes, and insight languages.
 *
 * Defined here as `as const` tuples; derived union types are inferred so
 * adding a value requires editing this file exactly once.
 * DB-types (db/types.ts) re-exports from this module so no import site
 * across src/ changes.
 */

// ─── Procedure ────────────────────────────────────────────────────────────────

export const PROCEDURE_TYPES = ['civil', 'penal'] as const;
export type ProcedureType = (typeof PROCEDURE_TYPES)[number];

// ─── Case roles ───────────────────────────────────────────────────────────────

export const CASE_ROLES = [
  'attore',
  'attore_civile',
  'resistente',
  'difesa',
  'pubblico_accusato',
  'parte_civile',
] as const;
export type CaseRole = (typeof CASE_ROLES)[number];

// ─── Document sides ───────────────────────────────────────────────────────────
// Covers all document-side values across civil and penal procedures, plus
// the 'sistema' placeholder used in extraction pipelines.

export const DOCUMENT_SIDES = [
  'attore',
  'convenuto',
  'difesa',
  'pm',
  'parte_civile',
  'sistema',
] as const;
export type DocumentSide = (typeof DOCUMENT_SIDES)[number];

// ─── Document classifications ─────────────────────────────────────────────────
// Canonical set after folding the classifier's extra values:
//   'email' -> 'submission'
//   'invoice' -> 'submission'

export const DOCUMENT_CLASSIFICATIONS = [
  'claim',
  'defense',
  'evidence',
  'submission',
  'testimony',
  'other',
] as const;
export type DocumentClassification = (typeof DOCUMENT_CLASSIFICATIONS)[number];

/** One law article accepted by the corpus persistence adapter. */
export interface CorpusArticle {
  id: string;
  law_name: string;
  article_number: string;
  text: string;
  effective_date: string | null;
  valid_from: string | null;
  valid_to: string | null;
  is_repealed: boolean;
  corpus_version: string;
}

// ─── Run state machine ────────────────────────────────────────────────────────

export const RUN_STATUSES = [
  'pending',
  'running',
  'completed',
  'stopped_at_cap',
  'stopped',
  'errored',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

// ─── Normalized outcomes ──────────────────────────────────────────────────────

export const NORMALIZED_OUTCOMES = [
  'favourable',
  'partial',
  'unfavourable',
  'not_applicable',
] as const;
export type NormalizedOutcome = (typeof NORMALIZED_OUTCOMES)[number];

// ─── Run outcome labels ───────────────────────────────────────────────────────

export const RUN_OUTCOME_LABELS = NORMALIZED_OUTCOMES;
export type RunOutcomeLabel = NormalizedOutcome;

/**
 * Export formats accepted by the run-export service.
 * The shared run-export service implements every format in this tuple.
 */
export const EXPORT_FORMATS = ['json', 'ndjson', 'md', 'txt', 'pdf'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

// ─── Act types ────────────────────────────────────────────────────────────────

export const ACT_TYPES = ['written', 'oral', 'ruling'] as const;
export type ActType = (typeof ACT_TYPES)[number];

// ─── Confidence levels ────────────────────────────────────────────────────────

export const CONFIDENCE_LEVELS = ['ALTO', 'MEDIO', 'BASSO'] as const;
export type ConfidenceLevel = (typeof CONFIDENCE_LEVELS)[number];
