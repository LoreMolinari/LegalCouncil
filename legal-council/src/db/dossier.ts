/**
 * CRUD operations for the `dossier` table.
 * One dossier per case, created and updated throughout the review cycle.
 */

import Database from 'better-sqlite3';
import { Dossier, DossierInsert, DossierUpdate } from './types.js';
import { generateUuid, isoTimestamp, nowIso, updateRow } from './utils.js';

/** Every column of a dossier row, in the order `toDossier` reads them. */
const DOSSIER_COLUMNS = 'id, case_id, facts, issues, timeline, finalized, created_at, updated_at';

/** A `dossier` row as SQLite returns it (`finalized` is 0/1). */
interface DossierRow {
  id: string;
  case_id: string;
  facts: string;
  issues: string;
  timeline: string;
  finalized: number;
  created_at: string;
  updated_at: string;
}

/** The one mapper from a stored dossier row to a Dossier. */
function toDossier(row: DossierRow): Dossier {
  return {
    id: row.id,
    case_id: row.case_id,
    facts: row.facts,
    issues: row.issues,
    timeline: row.timeline,
    finalized: row.finalized === 1,
    created_at: isoTimestamp(row.created_at),
    updated_at: isoTimestamp(row.updated_at),
  };
}

/**
 * Create a new dossier (draft) for a case.
 */
export function createDossier(db: Database.Database, input: DossierInsert): Dossier {
  const id = input.id ?? generateUuid();
  const now = nowIso();
  db.prepare(
    `INSERT INTO dossier (id, case_id, facts, issues, timeline, finalized, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(id, input.case_id, input.facts ?? '', input.issues ?? '', input.timeline ?? '', now, now);

  return getDossierByCaseId(db, input.case_id)!;
}

/**
 * Get a dossier by case ID.
 */
export function getDossierByCaseId(db: Database.Database, caseId: string): Dossier | undefined {
  const row = db.prepare(`SELECT ${DOSSIER_COLUMNS} FROM dossier WHERE case_id = ?`).get(caseId) as
    DossierRow | undefined;
  return row ? toDossier(row) : undefined;
}

/**
 * Update dossier content (facts, issues, timeline).
 */
export function updateDossier(
  db: Database.Database,
  caseId: string,
  input: DossierUpdate,
): Dossier | undefined {
  if (!getDossierByCaseId(db, caseId)) return undefined;
  updateRow(
    db,
    'dossier',
    { column: 'case_id', value: caseId },
    {
      facts: input.facts,
      issues: input.issues,
      timeline: input.timeline,
      finalized: input.finalized === undefined ? undefined : input.finalized ? 1 : 0,
    },
    { touch: 'updated_at' },
  );
  return getDossierByCaseId(db, caseId);
}

/**
 * Mark a dossier as finalized.
 * This gates run creation per spec Section 3.2.
 */
export function finalizeDossier(db: Database.Database, caseId: string): Dossier | undefined {
  return updateDossier(db, caseId, { finalized: true });
}

/**
 * Check if a dossier exists for a case.
 */
export function hasDossier(db: Database.Database, caseId: string): boolean {
  const result = db
    .prepare('SELECT COUNT(*) AS count FROM dossier WHERE case_id = ?')
    .get(caseId) as { count: number };
  return result.count > 0;
}

/**
 * Get all finalized dossiers (for cross-case analysis).
 */
export function listFinalizedDossiers(db: Database.Database): Dossier[] {
  const rows = db
    .prepare(
      `SELECT ${DOSSIER_COLUMNS} FROM dossier WHERE finalized = 1 ORDER BY julianday(updated_at) DESC`,
    )
    .all() as DossierRow[];
  return rows.map(toDossier);
}
