import type Database from 'better-sqlite3';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAppState, setAppState } from '../db/app-state.js';
import { getCaseById } from '../db/cases.js';
import { listRuns } from '../db/runs.js';
import type {
  CaseRole,
  DocumentClassification,
  DocumentSide,
  ProcedureType,
} from '../types/domain.js';
import { parseGlobalBudget } from '../types/global-budget.js';
import { createCaseRecord, deleteCaseRecord } from './cases.js';
import { loadDemoCorpus } from './corpus.js';
import { uploadDocumentWithText } from './document-uploads.js';
import { draftDossierLocally, finalizeCaseDossier, getDossierView } from './dossier.js';
import { ServiceError } from './errors.js';
import { LaunchRegistry } from './launch-registry.js';
import { createRunRecord } from './run-estimate.js';
import { readConfig } from './settings.js';

const DEMO_DOCUMENTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../demo-docs');

interface DemoDocument {
  filename: string;
  side: DocumentSide;
  classification: DocumentClassification;
}

interface DemoCase {
  type: ProcedureType;
  name: string;
  role: CaseRole;
  procedure: string;
  documents: DemoDocument[];
}

const DEMO_CASES: DemoCase[] = [
  {
    type: 'civil',
    name: 'Demo: controversia contrattuale',
    role: 'attore',
    procedure: 'civil_ordinary',
    documents: [
      { filename: '01-atto-citazione.txt', side: 'attore', classification: 'claim' },
      { filename: '02-comparsa-risposta.txt', side: 'convenuto', classification: 'defense' },
      { filename: '03-perizia-cta.txt', side: 'convenuto', classification: 'evidence' },
      {
        filename: '04-dichiarazione-direttore-it.txt',
        side: 'attore',
        classification: 'testimony',
      },
      { filename: '05-pec-risposta.txt', side: 'convenuto', classification: 'submission' },
      { filename: '06-specifiche-contrattuali.txt', side: 'attore', classification: 'evidence' },
    ],
  },
  {
    type: 'penal',
    name: 'Demo: procedimento per frode',
    role: 'difesa',
    procedure: 'penal_dibattimento',
    documents: [
      { filename: '07-attacco-pubblico-frode.txt', side: 'pm', classification: 'claim' },
      { filename: '08-dichiarazione-socio.txt', side: 'pm', classification: 'testimony' },
      { filename: '09-difesa-penal-frode.txt', side: 'difesa', classification: 'defense' },
    ],
  },
];

interface SeededDemo {
  case_type: ProcedureType;
  case_id: string;
  run_id: string;
  procedure_id: string;
  reused: boolean;
}

function marker(type: ProcedureType): string {
  return `demo.seed.${type}`;
}

function pendingRun(db: Database.Database, caseId: string, definition: DemoCase): string {
  const pending = listRuns(db, caseId).find(
    (run) =>
      run.parent_run_id === null &&
      run.status === 'pending' &&
      run.procedure_id === definition.procedure,
  );
  if (pending) return pending.id;
  const budget = parseGlobalBudget(readConfig(db).global_budget_usd.value);
  return createRunRecord(db, caseId, {
    procedureId: definition.procedure,
    nRuns: 1,
    capUsd: Math.min(1, budget),
  }).id;
}

async function seedCase(db: Database.Database, definition: DemoCase): Promise<SeededDemo> {
  const storedId = getAppState<string>(db, marker(definition.type));
  const existing = typeof storedId === 'string' ? getCaseById(db, storedId) : undefined;
  if (existing) {
    if (existing.procedure_type !== definition.type || !getDossierView(db, existing.id).finalized) {
      throw new ServiceError(
        'conflict',
        `The ${definition.type} demo case was changed or reopened; finalize it before seeding again.`,
      );
    }
    return {
      case_type: definition.type,
      case_id: existing.id,
      run_id: pendingRun(db, existing.id, definition),
      procedure_id: definition.procedure,
      reused: true,
    };
  }

  const documents = await Promise.all(
    definition.documents.map(async (document) => ({
      ...document,
      data: await readFile(join(DEMO_DOCUMENTS_DIR, document.filename)),
    })),
  );
  const case_ = createCaseRecord(db, {
    name: definition.name,
    procedure_type: definition.type,
    role: definition.role,
    proceeding_start_date: '2023-01-15',
  });
  try {
    for (const document of documents) await uploadDocumentWithText(db, case_.id, document);
    await draftDossierLocally(db, case_.id);
    finalizeCaseDossier(db, case_.id);
    const runId = pendingRun(db, case_.id, definition);
    setAppState(db, marker(definition.type), case_.id);
    return {
      case_type: definition.type,
      case_id: case_.id,
      run_id: runId,
      procedure_id: definition.procedure,
      reused: false,
    };
  } catch (error) {
    await deleteCaseRecord(db, case_.id, new LaunchRegistry()).catch(() => {});
    throw error;
  }
}

export async function seedDemo(
  db: Database.Database,
  selection: 'civil' | 'penal' | 'all' = 'all',
): Promise<SeededDemo[]> {
  if (!['civil', 'penal', 'all'].includes(selection)) {
    throw new ServiceError('validation', 'case must be civil, penal, or all');
  }
  loadDemoCorpus(db);
  const results: SeededDemo[] = [];
  for (const definition of DEMO_CASES) {
    if (selection === 'all' || selection === definition.type) {
      results.push(await seedCase(db, definition));
    }
  }
  return results;
}
