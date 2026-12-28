/**
 * The dossier of a case: the facts, issues and timeline the simulation runs read. Drafted locally
 * or with an AI provider from the case documents, edited by hand, then finalized (which locks the
 * documents) or reopened.
 */

import type Database from 'better-sqlite3';
import { isDeepStrictEqual } from 'node:util';
import { finalizeDossier, getDossierByCaseId, updateDossier } from '../db/dossier.js';
import { hasRunningRun } from '../db/runs.js';
import { listDocuments } from '../db/documents.js';
import type { Case, Document, Dossier } from '../db/types.js';
import type { ExtractedText } from '../types/extractor.js';
import { ServiceError } from './errors.js';
import { getCaseOrThrow } from './cases.js';
import { displayName, documentSource } from './documents.js';
import { readDocumentLocally } from './document-uploads.js';
import { ExtractionProvider } from './drafting-provider.js';
import { MockExtractionProvider } from './mock-drafting-provider.js';
import { DIRECT_ENDPOINTS, draftingTargetFromSettings } from './run-providers.js';
import { effectiveDraftingModel, readConfig } from './settings.js';
import {
  ExtractionOrchestrator,
  SIDE_ATTRIBUTION_ERRORS,
  validateSideAttribution,
} from '../core/extractor/index.js';
import { redactForStorage } from '../core/redact.js';

interface DossierView {
  case_id: string;
  facts: string;
  issues: string;
  timeline: string;
  finalized: boolean;
  updated_at: string;
}

function toDossierView(dossier: Dossier): DossierView {
  return {
    case_id: dossier.case_id,
    facts: dossier.facts,
    issues: dossier.issues,
    timeline: dossier.timeline,
    finalized: dossier.finalized,
    updated_at: dossier.updated_at,
  };
}

export function getDossierView(db: Database.Database, caseId: string): DossierView {
  getCaseOrThrow(db, caseId);
  const dossier = getDossierByCaseId(db, caseId);
  if (!dossier) throw new ServiceError('not_found', `Dossier not found for case ${caseId}`);
  return toDossierView(dossier);
}

interface DossierEdit {
  facts?: string;
  issues?: string;
  timeline?: string;
}

function getEditableCaseAndDossier(
  db: Database.Database,
  caseId: string,
): { case_: Case; dossier: Dossier } {
  const case_ = getCaseOrThrow(db, caseId);
  const dossier = getDossierByCaseId(db, caseId);
  if (!dossier) throw new ServiceError('not_found', `Dossier not found for case ${caseId}`);
  if (dossier.finalized) {
    throw new ServiceError('conflict', 'The dossier is finalized. Reopen it before editing.');
  }
  if (hasRunningRun(db, caseId)) {
    throw new ServiceError(
      'conflict',
      'A simulation of this case is running. Stop it before editing the dossier.',
    );
  }
  return { case_, dossier };
}

interface DraftSnapshot {
  case_: Pick<Case, 'procedure_type' | 'role'>;
  dossier: Dossier;
  documents: Document[];
}

function readDraftSnapshot(db: Database.Database, caseId: string): DraftSnapshot {
  const { case_, dossier } = getEditableCaseAndDossier(db, caseId);
  return {
    case_: { procedure_type: case_.procedure_type, role: case_.role },
    dossier,
    documents: listDocuments(db, caseId),
  };
}

function sameDraftSnapshot(left: DraftSnapshot, right: DraftSnapshot): boolean {
  const sortDocuments = (snapshot: DraftSnapshot) =>
    [...snapshot.documents].sort((a, b) => a.id.localeCompare(b.id));
  return isDeepStrictEqual(
    { ...left, documents: sortDocuments(left) },
    { ...right, documents: sortDocuments(right) },
  );
}

function staleDraft(): ServiceError {
  return new ServiceError(
    'conflict',
    'The dossier or its source documents changed while drafting. Review them and try again.',
  );
}

async function draftFromCurrentInput(
  db: Database.Database,
  caseId: string,
  produce: (snapshot: DraftSnapshot) => Promise<DossierEdit>,
): Promise<DossierView> {
  const snapshot = db.transaction(() => readDraftSnapshot(db, caseId))();
  if (snapshot.documents.length === 0) {
    throw new ServiceError('precondition', 'No documents uploaded for this case');
  }

  let edit: DossierEdit;
  try {
    edit = await produce(snapshot);
  } catch (error) {
    db.transaction(() => {
      const current = readDraftSnapshot(db, caseId);
      if (!sameDraftSnapshot(current, snapshot)) throw staleDraft();
    }).immediate();
    throw error;
  }

  return db
    .transaction(() => {
      const current = readDraftSnapshot(db, caseId);
      if (!sameDraftSnapshot(current, snapshot)) throw staleDraft();
      const updated = updateDossier(db, caseId, edit);
      if (!updated) throw new ServiceError('not_found', `Dossier not found for case ${caseId}`);
      return toDossierView(updated);
    })
    .immediate();
}

export function editDossier(db: Database.Database, caseId: string, edit: DossierEdit): DossierView {
  for (const [field, value] of Object.entries(edit)) {
    if (value !== undefined && typeof value !== 'string') {
      throw new ServiceError('validation', `${field} must be a string`);
    }
  }
  return db
    .transaction(() => {
      getEditableCaseAndDossier(db, caseId);
      const updated = updateDossier(db, caseId, edit);
      if (!updated) throw new ServiceError('not_found', `Dossier not found for case ${caseId}`);
      return toDossierView(updated);
    })
    .immediate();
}

/**
 * Local draft: the text of every uploaded document, grouped by side and
 * classification. A starting point for the user's review, not a finished dossier.
 */
export async function draftDossierLocally(
  db: Database.Database,
  caseId: string,
): Promise<DossierView> {
  return draftFromCurrentInput(db, caseId, async ({ documents }) => {
    const sections: string[] = [];
    for (const doc of documents) {
      const extracted = await readDocumentLocally(doc);
      const heading = `## [${doc.side} / ${doc.classification}] ${displayName(doc.id, doc.file_path)}`;
      sections.push(`${heading}\n\n${extracted.text.trim()}`);
    }
    return {
      facts: sections.join('\n\n'),
      issues: '',
      timeline: '',
    };
  });
}

interface AiDraftOptions {
  providerDisclosureConfirmed: boolean;
  expectedProvider?: string;
  expectedBaseUrl?: string;
  expectedModel?: string;
}

function requireDraftDestination(
  db: Database.Database,
  options: AiDraftOptions,
): { provider: string; baseUrl: string; model: string } {
  if (
    options.providerDisclosureConfirmed !== true ||
    typeof options.expectedProvider !== 'string' ||
    options.expectedProvider.length === 0 ||
    typeof options.expectedBaseUrl !== 'string' ||
    typeof options.expectedModel !== 'string'
  ) {
    const settings = readConfig(db);
    const provider = settings.default_provider.value;
    const destination =
      provider === 'mock'
        ? 'the offline mock provider (no network)'
        : provider === 'litellm'
          ? `the LiteLLM proxy at ${settings.litellm_base_url.value.trim() || '(URL not configured)'}`
          : provider === 'openai'
            ? `OpenAI at ${DIRECT_ENDPOINTS.openai}`
            : provider === 'anthropic'
              ? `Anthropic at ${DIRECT_ENDPOINTS.anthropic}`
              : `the configured provider ${provider}`;
    const model = effectiveDraftingModel(settings) || '(not configured)';
    throw new ServiceError(
      'consent_required',
      `AI drafting uses ${destination} with model ${model}. Extracted document text may be sent there. Confirm this disclosure with the expected provider, base URL and model to continue.`,
    );
  }
  return {
    provider: options.expectedProvider,
    baseUrl: options.expectedBaseUrl,
    model: options.expectedModel,
  };
}

/**
 * Cases with an AI draft running in this process. A second draft of the same case would pay for a
 * provider call whose result is then refused as stale. Another process is not covered.
 */
const aiDraftsRunning = new Set<string>();

/**
 * AI draft: sends extracted document text to the configured provider. Refused
 * unless the caller has confirmed that disclosure, and while another AI draft of the case runs.
 */
export async function draftDossierWithAi(
  db: Database.Database,
  caseId: string,
  options: AiDraftOptions,
): Promise<DossierView> {
  const expectedDestination = requireDraftDestination(db, options);
  if (aiDraftsRunning.has(caseId)) {
    throw new ServiceError(
      'conflict',
      'An AI draft of this case is already running. Wait for it to finish, then try again.',
    );
  }
  aiDraftsRunning.add(caseId);
  try {
    return await draftWithAi(db, caseId, expectedDestination);
  } finally {
    aiDraftsRunning.delete(caseId);
  }
}

function draftWithAi(
  db: Database.Database,
  caseId: string,
  expectedDestination: { provider: string; baseUrl: string; model: string },
): Promise<DossierView> {
  return draftFromCurrentInput(db, caseId, async ({ case_, documents }) => {
    const sources = documents.map((doc) => ({
      ...documentSource(doc),
      filePath: displayName(doc.id, doc.file_path),
    }));
    const attribution = validateSideAttribution(sources, case_.procedure_type);
    if (!attribution.valid) {
      throw new ServiceError(
        'validation',
        redactForStorage(`${SIDE_ATTRIBUTION_ERRORS} ${attribution.errors.join('; ')}`),
      );
    }

    try {
      const extracted: ExtractedText[] = [];
      for (const doc of documents) extracted.push(await readDocumentLocally(doc));
      const target = await draftingTargetFromSettings(db, undefined, expectedDestination);
      const orchestrator = new ExtractionOrchestrator(
        target.provider === 'mock' ? new MockExtractionProvider() : new ExtractionProvider(target),
      );
      const context = ExtractionOrchestrator.buildContext(
        case_.procedure_type,
        case_.role,
        extracted,
      );
      const { dossier } = await orchestrator.extract(caseId, context);
      return {
        facts: dossier.facts.map((f) => f.statement).join('\n'),
        issues: dossier.issues.map((i) => i.description).join('\n'),
        timeline: dossier.timeline.map((t) => `${t.date}: ${t.title}`).join('\n'),
      };
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      const named = documents.reduce(
        (text, doc) => text.split(doc.file_path).join(displayName(doc.id, doc.file_path)),
        reason,
      );
      throw new ServiceError('precondition', `AI extraction failed: ${redactForStorage(named)}`);
    }
  });
}

export function finalizeCaseDossier(db: Database.Database, caseId: string): DossierView {
  return db
    .transaction(() => {
      const current = getDossierView(db, caseId);
      if (current.finalized) throw new ServiceError('conflict', 'The dossier is already finalized');
      if (current.facts.trim() === '') {
        throw new ServiceError(
          'precondition',
          'The dossier has no facts. Draft or write it before finalizing.',
        );
      }
      const updated = finalizeDossier(db, caseId);
      if (!updated) throw new ServiceError('not_found', `Dossier not found for case ${caseId}`);
      return toDossierView(updated);
    })
    .immediate();
}

export function reopenCaseDossier(db: Database.Database, caseId: string): DossierView {
  return db
    .transaction(() => {
      const current = getDossierView(db, caseId);
      if (hasRunningRun(db, caseId)) {
        throw new ServiceError(
          'conflict',
          'A simulation of this case is running. Stop it before reopening the dossier.',
        );
      }
      if (!current.finalized) throw new ServiceError('conflict', 'The dossier is not finalized');
      const updated = updateDossier(db, caseId, { finalized: false });
      if (!updated) throw new ServiceError('not_found', `Dossier not found for case ${caseId}`);
      return toDossierView(updated);
    })
    .immediate();
}
