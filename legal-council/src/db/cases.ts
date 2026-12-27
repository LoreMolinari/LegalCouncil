/**
 * CRUD operations for the `cases` table.
 */

import Database from 'better-sqlite3';
import { Case, CaseInsert, CaseUpdate, CaseRole, ProcedureType } from './types.js';
import { generateUuid, isoTimestamp, nowIso, updateRow } from './utils.js';
import { legacyCaseWrite } from './legacy-write-guard.js';

/** A `cases` row as SQLite returns it (`dossier_finalized` is the derived 0/1 column). */
interface CaseRow {
  id: string;
  procedure_type: ProcedureType;
  role: CaseRole;
  proceeding_start_date: string;
  name: string | null;
  created_at: string;
  updated_at: string;
  dossier_finalized: number;
}

/**
 * Columns of a Case. `dossier_finalized` is derived from the dossier row, the one place the
 * finalized fact lives.
 */
const CASE_COLUMNS = `
  cases.id, cases.procedure_type, cases.role, cases.proceeding_start_date, cases.name,
  cases.created_at, cases.updated_at,
  EXISTS (
    SELECT 1 FROM dossier WHERE dossier.case_id = cases.id AND dossier.finalized = 1
  ) AS dossier_finalized`;

/** Coerce an SQLite row to a typed Case. */
function toCase(row: CaseRow): Case {
  return {
    id: row.id,
    procedure_type: row.procedure_type,
    role: row.role,
    proceeding_start_date: row.proceeding_start_date,
    dossier_finalized: row.dossier_finalized === 1,
    name: row.name,
    created_at: isoTimestamp(row.created_at),
    updated_at: isoTimestamp(row.updated_at),
  };
}

/**
 * Create a new case.
 */
export function createCase(db: Database.Database, input: CaseInsert): Case {
  const id = input.id ?? generateUuid();
  const now = nowIso();
  db.prepare(
    `INSERT INTO cases (id, procedure_type, role, proceeding_start_date, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, input.procedure_type, input.role, input.proceeding_start_date, now, now);

  return getCaseById(db, id)!;
}

/**
 * Get a case by ID.
 */
export function getCaseById(db: Database.Database, id: string): Case | undefined {
  const row = db.prepare(`SELECT ${CASE_COLUMNS} FROM cases WHERE id = ?`).get(id) as
    CaseRow | undefined;
  return row ? toCase(row) : undefined;
}

/**
 * List all cases, optionally filtered by procedure_type.
 */
export function listCases(
  db: Database.Database,
  options: { procedure_type?: ProcedureType } = {},
): Case[] {
  const sql = options.procedure_type
    ? `SELECT ${CASE_COLUMNS} FROM cases WHERE procedure_type = ? ORDER BY julianday(created_at) DESC`
    : `SELECT ${CASE_COLUMNS} FROM cases ORDER BY julianday(created_at) DESC`;
  const rows = options.procedure_type
    ? (db.prepare(sql).all(options.procedure_type) as CaseRow[])
    : (db.prepare(sql).all() as CaseRow[]);
  return rows.map(toCase);
}

/**
 * Update a case.
 */
export function updateCase(db: Database.Database, id: string, input: CaseUpdate): Case | undefined {
  if (!getCaseById(db, id)) return undefined;
  updateRow(
    db,
    'cases',
    { column: 'id', value: id },
    {
      procedure_type: input.procedure_type,
      role: input.role,
      proceeding_start_date: input.proceeding_start_date,
    },
    { touch: 'updated_at' },
  );
  return getCaseById(db, id);
}

/**
 * Delete a case (and cascade all related data).
 */
export function deleteCase(db: Database.Database, id: string): boolean {
  return legacyCaseWrite(db, id, () => {
    const existing = getCaseById(db, id);
    if (!existing) return false;
    db.prepare('DELETE FROM cases WHERE id = ?').run(id);
    return true;
  });
}

/** Set (or clear, with null) the display name of a case. */
export function setCaseName(db: Database.Database, id: string, name: string | null): void {
  db.prepare('UPDATE cases SET name = ?, updated_at = ? WHERE id = ?').run(name, nowIso(), id);
}
