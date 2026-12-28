import { createHash } from 'crypto';
import type { AiExtractionContext, DossierDraft } from '../../types/extractor.js';
import {
  DOCUMENT_CLASSIFICATIONS,
  DOCUMENT_SIDES,
  type DocumentClassification,
  type DocumentSide,
} from '../../types/domain.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

function numberArray(value: unknown): number[] {
  return Array.isArray(value)
    ? value.filter(
        (entry): entry is number =>
          typeof entry === 'number' && Number.isInteger(entry) && entry >= 0,
      )
    : [];
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && allowed.some((candidate) => candidate === value)
    ? (value as T)
    : fallback;
}

function entries(root: Record<string, unknown>, key: string): Record<string, unknown>[] {
  return Array.isArray(root[key]) ? root[key].filter(isRecord) : [];
}

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

function parseParties(root: Record<string, unknown>): DossierDraft['parties'] {
  return entries(root, 'parties').map((party, index) => ({
    id: text(party.id, `party-${index + 1}`),
    name: text(party.name, 'Sconosciuto'),
    role: oneOf(
      party.role,
      ['attore', 'convenuto', 'terzo_chiamato', 'consulente', 'witness', 'other'],
      'other',
    ),
    side: oneOf(party.side, DOCUMENT_SIDES, 'sistema'),
    address: text(party.address) || undefined,
    fiscalCode: text(party.fiscalCode) || undefined,
    representative: text(party.representative) || undefined,
    email: text(party.email) || undefined,
  }));
}

function parseFacts(root: Record<string, unknown>): DossierDraft['facts'] {
  return entries(root, 'facts').map((fact, index) => ({
    id: text(fact.id, `fact-${index + 1}`),
    statement: text(fact.statement),
    sources: numberArray(fact.sources),
    confidence: oneOf(fact.confidence, ['high', 'medium', 'low'], 'medium'),
    date: text(fact.date) || undefined,
  }));
}

function parseIssues(root: Record<string, unknown>): DossierDraft['issues'] {
  return entries(root, 'issues').map((issue, index) => ({
    id: text(issue.id, `issue-${index + 1}`),
    description: text(issue.description),
    legalBasis: stringArray(issue.legalBasis),
    raisedBy: stringArray(issue.raisedBy).filter((side): side is DocumentSide =>
      DOCUMENT_SIDES.some((allowed) => allowed === side),
    ),
    supportingFacts: stringArray(issue.supportingFacts),
    confidence: oneOf(issue.confidence, ['high', 'medium', 'low'], 'medium'),
  }));
}

function parseTimeline(root: Record<string, unknown>): DossierDraft['timeline'] {
  return entries(root, 'timeline').map((event, index) => ({
    id: text(event.id, `event-${index + 1}`),
    date: text(event.date),
    title: text(event.title),
    description: text(event.description),
    actor: oneOf(event.actor, DOCUMENT_SIDES, 'sistema'),
    sources: numberArray(event.sources),
    documentTypes: stringArray(event.documentTypes).filter((type): type is DocumentClassification =>
      DOCUMENT_CLASSIFICATIONS.some((allowed) => allowed === type),
    ),
  }));
}

function parseEvidence(root: Record<string, unknown>): DossierDraft['evidence'] {
  return entries(root, 'evidence').map((evidence, index) => ({
    id: text(evidence.id, `ev-${index + 1}`),
    description: text(evidence.description),
    documentRef: typeof evidence.documentRef === 'number' ? evidence.documentRef : 0,
    type: oneOf(
      evidence.type,
      ['documentary', 'technical', 'testimonial', 'circumstantial', 'other'],
      'other',
    ),
    probativeValue: oneOf(evidence.probativeValue, ['high', 'medium', 'low', 'missing'], 'medium'),
    notes: text(evidence.notes) || undefined,
  }));
}

function parseLawReferences(root: Record<string, unknown>): DossierDraft['lawReferences'] {
  return entries(root, 'lawReferences').map((reference) => ({
    lawName: text(reference.lawName, 'Sconosciuto'),
    articleNumber: text(reference.articleNumber),
    subject: text(reference.subject),
    context: text(reference.context),
  }));
}

function validateDraftSections(root: Record<string, unknown>): void {
  const sections = { facts: ['statement'], issues: ['description'], timeline: ['date', 'title'] };
  for (const [section, fields] of Object.entries(sections)) {
    const rows = root[section];
    if (
      !Array.isArray(rows) ||
      (section === 'facts' && rows.length === 0) ||
      !rows.every((row) => isRecord(row) && fields.every((field) => text(row[field]).trim()))
    ) {
      throw new Error(`AI extraction response has invalid ${section}`);
    }
  }
}

/** Parse the AI model's JSON response into a DossierDraft (no side attribution yet). */
export function parseAiResponse(raw: string, ctx: AiExtractionContext): DossierDraft {
  let cleaned = raw.trim();
  const fenceMatch = cleaned.match(/^```(?:json)?[^\S\n]*\n([\s\S]*?)\n```\s*$/);
  if (fenceMatch) cleaned = fenceMatch[1].trim();

  const jsonStart = cleaned.indexOf('{');
  if (jsonStart > 0) cleaned = cleaned.slice(jsonStart);
  const lastBrace = cleaned.lastIndexOf('}');
  if (lastBrace > jsonStart && lastBrace < cleaned.length - 1) {
    cleaned = cleaned.slice(0, lastBrace + 1);
  }

  const parsed: unknown = JSON.parse(cleaned);
  if (!isRecord(parsed)) throw new Error('AI extraction response must be a JSON object');
  const root = parsed;
  validateDraftSections(root);
  const referencedDocuments = ctx.documents.map((doc, index) => ({
    index,
    documentId: doc.documentId,
    side: doc.side,
    classification: doc.classification,
    label: doc.label,
  }));

  return {
    id: `dossier-${createHash('sha256')
      .update(ctx.documents.map((document) => document.documentId).join('|'))
      .digest('hex')
      .slice(0, 12)}`,
    caseId: '',
    extractedAt: new Date().toISOString(),
    parties: parseParties(root),
    referencedDocuments,
    facts: parseFacts(root),
    issues: parseIssues(root),
    timeline: parseTimeline(root),
    evidence: parseEvidence(root),
    lawReferences: parseLawReferences(root),
    documentCount: ctx.documents.length,
    totalCharactersProcessed: ctx.documents.reduce(
      (sum, document) => sum + document.text.length,
      0,
    ),
  };
}
