// ─── Procedure Definition Types ──────────────────────────────────────────────
// Extended types for procedure definitions including validation metadata.

import { type ProcedureDefinition } from '../../types/engine.js';

export interface ProcedureDefinitionWithMeta extends ProcedureDefinition {
  /** Source file path where this definition was loaded from */
  source?: 'bundled' | 'user';
  /** Validation report if loaded/validated */
  validationReport?: {
    valid: boolean;
    errors: { path: string; message: string }[];
    warnings: { path: string; message: string }[];
  };
}

export interface ProcedureListEntry {
  id: string;
  /** The case procedure type this procedure applies to ("civil", "penal"). */
  type?: string;
  version: number;
  label_it: string;
  applies_if?: string;
  law_basis?: string;
  roles_count: number;
  phases_count: number;
}

/**
 * Get a summary list of all procedures (for CLI/GUI display).
 */
export function toProcedureList(defs: ProcedureDefinition[]): ProcedureListEntry[] {
  return defs.map((d) => ({
    id: d.id,
    type: d.type,
    version: d.version,
    label_it: d.label_it,
    applies_if: d.applies_if,
    law_basis: d.law_basis,
    roles_count: d.roles.length,
    phases_count: d.phases.length,
  }));
}

/**
 * Check if a procedure applies based on proceeding start date.
 */
export function procedureApplies(
  definition: ProcedureDefinition,
  proceedingStartDate: string,
): boolean {
  if (!definition.applies_if) return true;

  // Parse the applies_if expression (simplified: "proceeding_start_date >= YYYY-MM-DD")
  const match = definition.applies_if.match(/proceeding_start_date\s*>=\s*(\d{4}-\d{2}-\d{2})/);
  if (!match) return true; // If we can't parse, default to applies

  const threshold = new Date(match[1]);
  const actual = new Date(proceedingStartDate);

  return actual >= threshold;
}
