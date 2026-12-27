/**
 * Document Extraction Pipeline — main orchestrator.
 *
 * This is the entry point for the extraction module. It coordinates:
 * 1. Document parsing (PDF / DOCX / text)
 * 2. AI-driven structured extraction
 * 3. Side attribution and classification tracking
 * 4. Structured dossier assembly
 *
 * Usage:
 *   const pipeline = new ExtractionPipeline({ aiProvider });
 *   const result = await pipeline.run(caseId, documents, procedureType, userRole);
 *   console.log(result.dossier);
 */

import type {
  DocumentParser,
  DocumentSource,
  DossierDraft,
  ExtractedText,
  ExtractionResult,
  PipelineEvent,
  StructuredDossier,
} from '../../types/extractor.js';
import * as fs from 'node:fs';
import { PdfParser } from './pdf.js';
import { DocxParser } from './docx.js';
import { TextParser } from './text.js';
import { NO_TEXT_MESSAGE } from './parse-result.js';
import { ExtractionOrchestrator, type AiProvider } from './orchestrator.js';
import {
  validateSideAttribution,
  computeSideAttribution,
  enrichDossierAttribution,
} from './classification.js';

/** The start of the failure message for documents whose side does not fit the procedure. */
export const SIDE_ATTRIBUTION_ERRORS = 'Side attribution errors:';

// ─── Parser registry ────────────────────────────────────────────────────────

function getParser(format: string): DocumentParser {
  switch (format) {
    case 'pdf':
      return new PdfParser();
    case 'docx':
      return new DocxParser();
    case 'txt':
    case 'text':
    case 'md':
      return new TextParser();
    default:
      throw new Error(`Unsupported document format: ${format}. Supported: pdf, docx, text`);
  }
}

// ─── Pipeline events ────────────────────────────────────────────────────────

function event(
  step: PipelineEvent['step'],
  status: PipelineEvent['status'],
  message?: string,
  progress?: number,
): PipelineEvent {
  return { step, status, message, progress, timestamp: new Date().toISOString() };
}

function validateInputs(
  documents: DocumentSource[],
  procedureType: 'civil' | 'penal',
  maxFileSizeMB: number,
): void {
  for (const document of documents) {
    const stat = fs.statSync(document.filePath);
    if (stat.size > maxFileSizeMB * 1024 * 1024) {
      throw new Error(
        `Document "${document.filePath}" exceeds the ${maxFileSizeMB} MB size limit.`,
      );
    }
  }
  const attribution = validateSideAttribution(documents, procedureType);
  if (!attribution.valid) {
    throw new Error(`${SIDE_ATTRIBUTION_ERRORS} ${attribution.errors.join('; ')}`);
  }
}

async function parseDocuments(documents: DocumentSource[]): Promise<ExtractedText[]> {
  const extractedTexts: ExtractedText[] = [];
  for (const source of documents) {
    const parsed = await getParser(source.format).parse(source);
    if (parsed.kind === 'no_text') throw new Error(NO_TEXT_MESSAGE);
    extractedTexts.push(parsed);
  }
  return extractedTexts;
}

async function extractDossier(
  caseId: string,
  procedureType: 'civil' | 'penal',
  userRole: string,
  extractedTexts: ExtractedText[],
  aiProvider: AiProvider,
  events: PipelineEvent[],
): Promise<DossierDraft> {
  events.push(event('ai-extract', 'started', 'Running AI extraction...'));
  const context = ExtractionOrchestrator.buildContext(procedureType, userRole, extractedTexts);
  const orchestrator = new ExtractionOrchestrator(aiProvider);
  const { dossier } = await orchestrator.extract(caseId, context);
  events.push(
    event(
      'ai-extract',
      'completed',
      `Extracted ${dossier.facts.length} facts, ${dossier.issues.length} issues, ${dossier.timeline.length} timeline events`,
    ),
  );
  return dossier;
}

function attributeDossier(
  dossier: DossierDraft,
  documents: DocumentSource[],
  events: PipelineEvent[],
): StructuredDossier {
  events.push(event('attribution', 'started', 'Computing side attribution...'));
  const enriched: StructuredDossier = {
    ...enrichDossierAttribution(dossier, documents),
    sideAttribution: computeSideAttribution(documents),
  };
  events.push(
    event(
      'attribution',
      'completed',
      `Side attribution: Attore=${enriched.sideAttribution.attore}, Convenuto=${enriched.sideAttribution.convenuto}, Other=${enriched.sideAttribution.other}`,
    ),
  );
  return enriched;
}

// ─── Main pipeline ──────────────────────────────────────────────────────────

interface ExtractionPipelineOptions {
  /** The AI provider the dossier is drafted with (the caller chooses the endpoint and key). */
  aiProvider: AiProvider;
}

export class ExtractionPipeline {
  private aiProvider: AiProvider;

  constructor(options: ExtractionPipelineOptions) {
    this.aiProvider = options.aiProvider;
  }

  /**
   * Run the full extraction pipeline on a set of documents.
   *
   * @param caseId — Unique case identifier
   * @param documents — Document sources with side attribution and classification
   * @param procedureType — Civil or penal
   * @param userRole — User's role in the case
   * @returns ExtractionResult with structured dossier
   */
  async run(
    caseId: string,
    documents: DocumentSource[],
    procedureType: 'civil' | 'penal',
    userRole: string,
    maxFileSizeMB: number = 50,
  ): Promise<ExtractionResult> {
    const startTime = Date.now();
    const events: PipelineEvent[] = [];

    try {
      events.push(event('parse', 'started', `Validating ${documents.length} documents...`));
      validateInputs(documents, procedureType, maxFileSizeMB);
      events.push(event('parse', 'completed', 'Validation passed', 20));
      events.push(event('parse', 'started', 'Parsing documents...'));
      const extractedTexts = await parseDocuments(documents);
      events.push(event('parse', 'completed', `Parsed ${extractedTexts.length} documents`));
      const dossier = await extractDossier(
        caseId,
        procedureType,
        userRole,
        extractedTexts,
        this.aiProvider,
        events,
      );
      const enrichedDossier = attributeDossier(dossier, documents, events);
      events.push(event('dossier-merge', 'completed', 'Pipeline complete'));

      return {
        success: true,
        events,
        dossier: enrichedDossier,
        extractedTexts,
        durationMs: Date.now() - startTime,
      };
    } catch (error) {
      const durationMs = Date.now() - startTime;

      // Add failure event to existing events
      events.push(
        event('parse', 'failed', error instanceof Error ? error.message : String(error), undefined),
      );

      return {
        success: false,
        events,
        dossier: null,
        extractedTexts: [],
        durationMs,
      };
    }
  }
}
