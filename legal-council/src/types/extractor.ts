/**
 * Extraction module types — core data structures for document parsing
 * and AI-driven dossier extraction.
 *
 * All types are intentionally parser-agnostic so the orchestrator can
 * swap implementations without changing contract surface area.
 */

// ─── Document source ────────────────────────────────────────────────────────

export type DocumentFormat = 'pdf' | 'docx' | 'text';

/** Canonical document classification — single source in src/types/domain.ts */
export type { DocumentClassification } from '../types/domain.js';

/** Canonical document side — single source in src/types/domain.ts */
export type { DocumentSide } from '../types/domain.js';

// Local import for use in interface definitions (isolatedModules requires it).
import type { DocumentClassification, DocumentSide } from '../types/domain.js';

export interface DocumentSource {
  /** Absolute path to the uploaded file (never leaves the machine) */
  filePath: string;
  /** File extension / MIME-derived format */
  format: DocumentFormat;
  /** Byte size of the original file */
  sizeBytes: number;
  /** Side that submitted the document: Attore or Convenuto (or penal equivalent); '' until attributed */
  side: DocumentSide | '';
  /** User-assigned classification */
  classification: DocumentClassification;
  /** Optional free-form label (e.g. "Contratto principale") */
  label?: string;
}

/**
 * The side a document is attributed to. '' means the document is unattributed:
 * no side has been assigned to it yet.
 */
type DocumentAttribution = DocumentSide | '';

// ─── Extracted content ──────────────────────────────────────────────────────

/** Raw text extracted from a single document */
export interface ExtractedText {
  /** Document identifier */
  documentId: string;
  /** Side that owns this document */
  side: DocumentAttribution;
  /** User-assigned classification */
  classification: DocumentClassification;
  /** Optional human label */
  label?: string;
  /** Full extracted text content */
  text: string;
  /** Number of pages (PDFs only; 1 for text/docx) */
  pageCount: number;
  /** Language detection hint (defaults to 'it') */
  detectedLanguage?: string;
  /** Set when a reader of the document may not see some of the text: tiny, or white on white */
  possiblyInvisible?: true;
  /** Whether this content was produced by an AI model */
  isAiGenerated?: boolean;
}

/**
 * A parser's typed result. `no_text` means the document has no extractable text (a scanned PDF,
 * a blank file); it is never an empty `text` result.
 */
export type ParseResult = ({ kind: 'text' } & ExtractedText) | { kind: 'no_text' };

// ─── Dossier output ─────────────────────────────────────────────────────────

/** A single fact with source attribution */
interface FactEntry {
  id: string;
  /** Human-readable fact statement in Italian */
  statement: string;
  /** Which documents support this fact (by document index) */
  sources: number[];
  /** Confidence: how certain the AI is about this fact */
  confidence: 'high' | 'medium' | 'low';
  /** Optional timestamp if the fact is date-bound */
  date?: string;
  /** Internal: sides that contributed to this fact (enriched by classification module) */
  _attributedSides?: DocumentAttribution[];
}

/** A single legal issue identified in the dossier */
interface IssueEntry {
  id: string;
  /** Issue description in Italian */
  description: string;
  /** Applicable legal articles (e.g. "art. 1453 c.c.") */
  legalBasis?: string[];
  /** Which side raises this issue (if identifiable) */
  raisedBy?: DocumentSide[];
  /** Supporting facts */
  supportingFacts: string[]; // references to FactEntry.id
  /** Confidence */
  confidence: 'high' | 'medium' | 'low';
}

/** A timeline event */
interface TimelineEntry {
  id: string;
  /** Date of the event (ISO date string, may be partial: "2023-01") */
  date: string;
  /** Short title */
  title: string;
  /** Full description */
  description: string;
  /** Side that performed the action */
  actor?: DocumentSide;
  /** Supporting documents */
  sources: number[];
  /** Document types involved */
  documentTypes?: DocumentClassification[];
}

/** One identified party (person or entity) */
interface PartyEntry {
  id: string;
  name: string;
  role: 'attore' | 'convenuto' | 'terzo_chiamato' | 'consulente' | 'witness' | 'other';
  side: DocumentSide;
  address?: string;
  fiscalCode?: string;
  representative?: string;
  email?: string;
}

/** Evidence item with probative value assessment */
interface EvidenceEntry {
  id: string;
  description: string;
  documentRef: number; // index into documents array
  type: 'documentary' | 'technical' | 'testimonial' | 'circumstantial' | 'other';
  probativeValue: 'high' | 'medium' | 'low' | 'missing';
  notes?: string;
}

/** Side attribution counts */
export interface SideAttribution {
  attore: number;
  convenuto: number;
  other: number;
}

/** Law article reference extracted during AI analysis */
interface LawArticleRef {
  /** e.g. "Codice Civile" */
  lawName: string;
  /** e.g. "1453" */
  articleNumber: string;
  /** Matter/topic */
  subject: string;
  /** Context of use in this case */
  context: string;
}

// ─── Structured dossier ─────────────────────────────────────────────────────

export interface StructuredDossier {
  /** Unique dossier identifier */
  id: string;
  /** Case identifier this dossier belongs to */
  caseId: string;
  /** Extraction timestamp */
  extractedAt: string;
  /** Parties identified across all documents */
  parties: PartyEntry[];
  /** Documents referenced in this dossier */
  referencedDocuments: {
    index: number;
    documentId: string;
    side: DocumentAttribution;
    classification: DocumentClassification;
    label?: string;
  }[];
  /** Extracted facts */
  facts: FactEntry[];
  /** Identified legal issues */
  issues: IssueEntry[];
  /** Chronological timeline */
  timeline: TimelineEntry[];
  /** Evidence catalog */
  evidence: EvidenceEntry[];
  /** Law article references */
  lawReferences: LawArticleRef[];
  /** Side attribution summary */
  sideAttribution: SideAttribution;
  /** Total document count processed */
  documentCount: number;
  /** Total characters processed */
  totalCharactersProcessed: number;
}

/**
 * A dossier as the AI extraction returns it: everything but side attribution, which the
 * pipeline computes once from the documents.
 */
export type DossierDraft = Omit<StructuredDossier, 'sideAttribution'>;

// ─── Extraction pipeline ────────────────────────────────────────────────────

/** Step in the extraction pipeline */
type PipelineStep = 'parse' | 'ai-extract' | 'classify' | 'attribution' | 'dossier-merge';

export interface PipelineEvent {
  step: PipelineStep;
  status: 'started' | 'running' | 'completed' | 'failed' | 'skipped';
  message?: string;
  progress?: number; // 0-100
  timestamp: string;
  error?: string;
  metadata?: Record<string, unknown>;
}

export interface ExtractionResult {
  /** Whether the pipeline completed successfully */
  success: boolean;
  /** Pipeline events for this run */
  events: PipelineEvent[];
  /** Final structured dossier (null if failed) */
  dossier: StructuredDossier | null;
  /** Raw extracted texts (one per document) */
  extractedTexts: ExtractedText[];
  /** Duration in milliseconds */
  durationMs: number;
}

// ─── AI prompt context ──────────────────────────────────────────────────────

/** Context fed to the AI extraction model */
export interface AiExtractionContext {
  /** Case procedure type: civil or penal */
  procedureType: 'civil' | 'penal';
  /** User's role */
  userRole: DocumentSide;
  /** All extracted texts from the case */
  documents: ExtractedText[];
  /** Language the model should respond in */
  outputLanguage: 'it' | 'en';
}

// ─── Parser interface ───────────────────────────────────────────────────────

/**
 * Every parser implements this interface. The orchestrator dispatches to the
 * correct parser based on the DocumentSource.format.
 */
export interface DocumentParser {
  /** Supported format string */
  format: DocumentFormat;
  /**
   * Parse a document file and return its typed result.
   * @throws Error if the file cannot be read or parsed.
   */
  parse(source: DocumentSource): Promise<ParseResult>;
  /** Parse the document's bytes (the file content) without reading the file. */
  parseBytes(source: DocumentSource, data: Buffer): Promise<ParseResult>;
}
