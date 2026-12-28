/**
 * Cases: create, rename, delete (with their files) and read. A case is the container for its
 * documents, dossier, runs and insights.
 */

import type Database from 'better-sqlite3';
import * as fsp from 'node:fs/promises';
import { resolve } from 'node:path';
import { eraseCase } from '../db/case-erasure.js';
import { createCase, getCaseById, listCases, setCaseName } from '../db/cases.js';
import { createDossier } from '../db/dossier.js';
import { listDocuments } from '../db/documents.js';
import { generateUuid } from '../db/utils.js';
import type { Case, Document } from '../db/types.js';
import { CASE_ROLES, PROCEDURE_TYPES, type CaseRole, type ProcedureType } from '../types/domain.js';
import { ServiceError } from './errors.js';
import type { LaunchRegistry } from './launch-registry.js';
import {
  assertInside,
  managedRoot,
  removableManagedPath,
  removeManagedFile,
} from './managed-files.js';

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const MAX_CASE_NAME = 120;

/** The roles a client can hold in each procedure type. */
const ROLES_BY_PROCEDURE_TYPE: Record<ProcedureType, readonly CaseRole[]> = {
  civil: ['attore', 'attore_civile', 'resistente'],
  penal: ['difesa', 'pubblico_accusato', 'parte_civile'],
};

interface NewCase {
  id?: string;
  name?: string | null;
  procedure_type: string;
  role: string;
  proceeding_start_date: string;
}

export function createCaseRecord(db: Database.Database, input: NewCase): Case {
  if (!PROCEDURE_TYPES.includes(input.procedure_type as ProcedureType)) {
    throw new ServiceError(
      'validation',
      `Invalid procedure type "${input.procedure_type}". Valid: ${PROCEDURE_TYPES.join(', ')}`,
    );
  }
  if (!CASE_ROLES.includes(input.role as CaseRole)) {
    throw new ServiceError(
      'validation',
      `Invalid role "${input.role}". Valid: ${CASE_ROLES.join(', ')}`,
    );
  }
  const roles = ROLES_BY_PROCEDURE_TYPE[input.procedure_type as ProcedureType];
  if (!roles.includes(input.role as CaseRole)) {
    throw new ServiceError(
      'validation',
      `Role "${input.role}" does not belong to a ${input.procedure_type} case. Valid: ${roles.join(', ')}`,
    );
  }
  if (!isIsoDate(input.proceeding_start_date)) {
    throw new ServiceError(
      'validation',
      'proceeding_start_date must be a valid date in YYYY-MM-DD format',
    );
  }
  const id = input.id ?? `case-${generateUuid()}`;
  if (!ID_PATTERN.test(id)) {
    throw new ServiceError(
      'validation',
      'Case id may contain only letters, digits, "_" and "-" (max 64 characters)',
    );
  }
  const name = validateCaseName(input.name);
  db.transaction(() => {
    if (getCaseById(db, id)) {
      throw new ServiceError('conflict', `Case "${id}" already exists`);
    }
    createCase(db, {
      id,
      procedure_type: input.procedure_type as ProcedureType,
      role: input.role as CaseRole,
      proceeding_start_date: input.proceeding_start_date,
    });
    createDossier(db, { id: `dossier-${id}`, case_id: id, facts: '', issues: '', timeline: '' });
    if (name !== null) setCaseName(db, id, name);
  }).immediate();
  return getCaseOrThrow(db, id);
}

/** Null or an empty string clears the name. */
function validateCaseName(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new ServiceError('validation', 'name must be a string');
  const trimmed = value.trim();
  if (trimmed.length > MAX_CASE_NAME)
    throw new ServiceError('validation', `name must be at most ${MAX_CASE_NAME} characters`);
  return trimmed === '' ? null : trimmed;
}

export function updateCaseRecord(
  db: Database.Database,
  caseId: string,
  input: { name?: unknown },
): Case {
  getCaseOrThrow(db, caseId);
  if (input.name !== undefined) {
    setCaseName(db, caseId, validateCaseName(input.name));
  }
  return getCaseOrThrow(db, caseId);
}

/**
 * Erase a case: its dossier, documents (and their managed copies), insights, runs and the strict
 * launch history of those runs. Refused while one of its simulations is running or has not
 * settled and released its reservation.
 */
export async function deleteCaseRecord(
  db: Database.Database,
  caseId: string,
  registry: LaunchRegistry,
  log: (message: string) => void = () => {},
): Promise<void> {
  getCaseOrThrow(db, caseId);

  const root = managedRoot();
  const caseDir = resolve(root, caseId);
  assertInside(root, caseDir);

  // Listed in the erasing transaction, so a document another process added first is removed too.
  let documents: Document[] = [];
  const outcome = eraseCase(
    db,
    caseId,
    (runIds) => runIds.some((id) => registry.has(id)),
    () => {
      documents = listDocuments(db, caseId);
    },
  );
  if (outcome === 'not_found') throw new ServiceError('not_found', `Case not found: ${caseId}`);
  if (outcome === 'active') {
    throw new ServiceError(
      'conflict',
      'A simulation of this case is running or has not settled. Stop it before deleting the case.',
    );
  }

  // The rows are gone; removing the files is best effort. Leftovers are reported without paths.
  let leftovers = 0;
  for (const doc of documents) {
    try {
      await removeManagedFile(doc.file_path);
    } catch {
      leftovers += 1;
    }
  }
  try {
    const folder = await removableManagedPath(caseDir);
    if (folder) await fsp.rmdir(folder);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') leftovers += 1;
  }
  if (leftovers > 0) {
    log(
      `Could not remove ${leftovers} managed file(s) of a deleted case; remove them from the documents folder manually.`,
    );
  }
}

export function getCaseOrThrow(db: Database.Database, caseId: string): Case {
  const case_ = getCaseById(db, caseId);
  if (!case_) throw new ServiceError('not_found', `Case not found: ${caseId}`);
  return case_;
}

export function listCaseRecords(
  db: Database.Database,
  options: { procedure_type?: ProcedureType } = {},
): Case[] {
  return listCases(db, options);
}

/** A real calendar date written YYYY-MM-DD. */
export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
