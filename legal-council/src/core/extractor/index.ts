/**
 * Document Extraction Module — Public API
 *
 * Provides parsers for PDF, DOCX, and text documents,
 * with AI-driven structured extraction producing a legal dossier
 * (facts, issues, timeline, parties, evidence, law references).
 *
 * Quick start:
 *   import { ExtractionPipeline } from './core/extractor/index.js';
 *   const pipeline = new ExtractionPipeline({ aiProvider });
 *   const result = await pipeline.run(
 *     caseId: 'case-001',
 *     documents: [
 *       {
 *         filePath: '/path/to/contract.pdf',
 *         format: 'pdf',
 *         sizeBytes: 123456,
 *         side: 'attore',
 *         classification: 'claim',
 *       },
 *     ],
 *     procedureType: 'civil',
 *     userRole: 'attore',
 *   );
 *   console.log(result.dossier.facts);
 */

// ─── Types ──────────────────────────────────────────────────────────────────
export type {
  DocumentFormat,
  DocumentSource,
  DocumentSide,
  DocumentClassification,
  ExtractedText,
  ParseResult,
  StructuredDossier,
  PipelineEvent,
  ExtractionResult,
  AiExtractionContext,
  DocumentParser,
} from '../../types/extractor.js';

// ─── Parsers ────────────────────────────────────────────────────────────────
export { PdfParser } from './pdf.js';
export { DocxParser } from './docx.js';
export { TextParser } from './text.js';
export { NO_TEXT_MESSAGE } from './parse-result.js';

// ─── AI Provider ────────────────────────────────────────────────────────────
export { ExtractionOrchestrator } from './orchestrator.js';
export type { AiProvider } from './orchestrator.js';

// ─── Classification & Attribution ───────────────────────────────────────────
export {
  computeSideAttribution,
  validateSideAttribution,
  enrichDossierAttribution,
} from './classification.js';

// ─── Main Pipeline ──────────────────────────────────────────────────────────
export { ExtractionPipeline, SIDE_ATTRIBUTION_ERRORS } from './pipeline.js';
