/**
 * Side attribution and document classification tracking.
 *
 * Side attribution ensures every document in the dossier is correctly
 * associated with the party that submitted it (Attore/Convenuto for civil,
 * difesa/PM/parte civile for penal). This tracking is used throughout
 * the simulation to attribute arguments and evidence correctly.
 *
 * Classification is user-assigned at upload time per the spec.
 * Canonical set from src/types/domain.ts:
 *   claim, defense, evidence, submission, testimony, other
 *
 */

import type { DocumentSource, DossierDraft, SideAttribution } from '../../types/extractor.js';

// ─── Side Attribution ───────────────────────────────────────────────────────

const CONVENUTO_SIDES: ReadonlySet<string> = new Set(['convenuto', 'pm', 'parte_civile']);

/**
 * Build the side attribution summary for a dossier. Computed once, by the pipeline.
 * `sistema` (system documents) counts as other; an empty or unrecognised side defaults to
 * attore.
 */
export function computeSideAttribution(documents: DocumentSource[]): SideAttribution {
  let attore = 0;
  let convenuto = 0;
  let other = 0;

  for (const doc of documents) {
    if (CONVENUTO_SIDES.has(doc.side)) convenuto++;
    else if (doc.side === 'sistema') other++;
    else attore++;
  }

  return { attore, convenuto, other };
}

/** The document sides each procedure type accepts. */
export const SIDES_BY_PROCEDURE: Readonly<Record<'civil' | 'penal', readonly string[]>> = {
  civil: ['attore', 'convenuto', 'sistema'],
  penal: ['difesa', 'pm', 'parte_civile', 'sistema'],
};

/**
 * Validate side attribution consistency.
 * Penal cases must have PM/difesa, not Attore/Convenuto.
 */
export function validateSideAttribution(
  sources: DocumentSource[],
  procedureType: 'civil' | 'penal',
): { valid: boolean; errors: string[] } {
  const allowed = SIDES_BY_PROCEDURE[procedureType === 'civil' ? 'civil' : 'penal'];
  const errors = sources
    .filter((doc) => !allowed.includes(doc.side))
    .map(
      (doc) =>
        `Document "${doc.filePath}" has invalid side "${doc.side}" for ${procedureType} procedure. ` +
        `Expected: ${allowed.slice(0, -1).join(', ')}, or ${allowed[allowed.length - 1]}.`,
    );
  return { valid: errors.length === 0, errors };
}

// ─── Classification Helpers ─────────────────────────────────────────────────

// ─── Dossier Attribution Tracking ───────────────────────────────────────────

/**
 * Enrich an extracted dossier with the side of each fact's sources.
 * Side attribution counts are not computed here: the pipeline owns that single pass.
 */
export function enrichDossierAttribution(
  dossier: DossierDraft,
  sources: DocumentSource[],
): DossierDraft {
  // Build a map from file path to source
  const sourceMap = new Map<string, DocumentSource>();
  for (const doc of sources) {
    sourceMap.set(doc.filePath, doc);
  }

  // Enrich facts with side attribution
  const enrichedFacts = dossier.facts.map((fact) => {
    const sides = fact.sources
      .filter((idx) => idx >= 0 && idx < dossier.referencedDocuments.length)
      .map((idx) => dossier.referencedDocuments[idx].side);
    return { ...fact, _attributedSides: Array.from(new Set(sides)) };
  });

  return {
    ...dossier,
    facts: enrichedFacts,
    documentCount: sources.length,
  };
}
