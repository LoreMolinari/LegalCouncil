/**
 * CRUD operations for the `insights` table.
 * One insight per case, aggregated across all runs.
 *
 * Encoding: `run_ids` is a JSON array. `strengths`, `weaknesses` and `actionable_points` are
 * TEXT; a value given as a string is stored as-is (callers pass JSON they already encoded), and a
 * value given as an array is JSON-encoded here, exactly once, on both the insert and the update path.
 */

import Database from 'better-sqlite3';
import { Insight, InsightContent, InsightInsert, InsightUpdate } from './types.js';
import { generateUuid, isoTimestamp, nowIso, updateRow } from './utils.js';

/** Every column of an insight row, in the order `toInsight` reads them. */
const INSIGHT_COLUMNS =
  'id, case_id, run_ids, strengths, weaknesses, actionable_points, generated_at';

/** An `insights` row as SQLite returns it: every column is TEXT. */
interface InsightRow {
  id: string;
  case_id: string;
  run_ids: string;
  strengths: string;
  weaknesses: string;
  actionable_points: string;
  generated_at: string;
}

/**
 * Create a new insight record for a case.
 */
export function createInsight(db: Database.Database, input: InsightInsert): Insight {
  const id = input.id ?? generateUuid();

  db.prepare(
    `INSERT INTO insights (id, case_id, run_ids, strengths, weaknesses, actionable_points, generated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.case_id,
    JSON.stringify(input.run_ids ?? []),
    input.strengths ?? '',
    input.weaknesses ?? '',
    encodeColumn(input.actionable_points ?? []),
    nowIso(),
  );

  return getInsightByCaseId(db, input.case_id)!;
}

/**
 * Get an insight by case ID.
 */
export function getInsightByCaseId(db: Database.Database, caseId: string): Insight | undefined {
  const row = db
    .prepare(`SELECT ${INSIGHT_COLUMNS} FROM insights WHERE case_id = ?`)
    .get(caseId) as InsightRow | undefined;
  return row ? toInsight(row) : undefined;
}

/**
 * Update an existing insight.
 * Creates one if it doesn't exist.
 */
export function updateInsight(
  db: Database.Database,
  caseId: string,
  input: InsightUpdate,
): Insight {
  const existing = getInsightByCaseId(db, caseId);

  if (existing) {
    updateRow(
      db,
      'insights',
      { column: 'case_id', value: caseId },
      {
        run_ids: input.run_ids === undefined ? undefined : JSON.stringify(input.run_ids),
        strengths: input.strengths,
        weaknesses: input.weaknesses,
        actionable_points:
          input.actionable_points === undefined ? undefined : encodeColumn(input.actionable_points),
      },
    );
    return getInsightByCaseId(db, caseId)!;
  }

  // Create if doesn't exist
  return createInsight(db, {
    id: generateUuid(),
    case_id: caseId,
    run_ids: input.run_ids,
    strengths: input.strengths ?? '',
    weaknesses: input.weaknesses ?? '',
    actionable_points: input.actionable_points ?? [],
  });
}

/**
 * Store a freshly generated insight for a case: every column of an existing row is replaced (run_ids
 * included, never appended) and generated_at is refreshed. Creates the row when the case has none.
 */
export function saveInsight(
  db: Database.Database,
  caseId: string,
  content: InsightContent,
): Insight {
  const runIds = JSON.stringify(content.run_ids);
  const actionablePoints = encodeColumn(content.actionable_points);
  const updated = db
    .prepare(
      `UPDATE insights SET run_ids = ?, strengths = ?, weaknesses = ?, actionable_points = ?, generated_at = ?
       WHERE case_id = ?`,
    )
    .run(runIds, content.strengths, content.weaknesses, actionablePoints, nowIso(), caseId);
  if (updated.changes === 0) {
    return createInsight(db, { id: generateUuid(), case_id: caseId, ...content });
  }
  return getInsightByCaseId(db, caseId)!;
}

/**
 * Delete an insight by case ID.
 */
export function deleteInsight(db: Database.Database, caseId: string): boolean {
  return db.prepare('DELETE FROM insights WHERE case_id = ?').run(caseId).changes > 0;
}

/**
 * Get all insights with case info (for listing).
 */
export function listAllInsights(db: Database.Database): Insight[] {
  const rows = db
    .prepare(`SELECT ${INSIGHT_COLUMNS} FROM insights ORDER BY julianday(generated_at) DESC`)
    .all() as InsightRow[];
  return rows.map(toInsight);
}

/**
 * Add a run ID to an insight's run_ids array.
 */
export function addRunToInsight(
  db: Database.Database,
  caseId: string,
  runId: string,
): Insight | undefined {
  const existing = getInsightByCaseId(db, caseId);
  if (!existing) return undefined;

  const runIds = [...new Set([...existing.run_ids, runId])];
  return updateInsight(db, caseId, { run_ids: runIds });
}

// ─── Row mapping ─────────────────────────────────────────────────────────────

/** The one mapper from a stored row to an Insight. */
function toInsight(row: InsightRow): Insight {
  return {
    id: row.id,
    case_id: row.case_id,
    run_ids: parseRunIds(row.run_ids),
    strengths: row.strengths,
    weaknesses: row.weaknesses,
    actionable_points: decodeJsonColumn(row.actionable_points),
    generated_at: isoTimestamp(row.generated_at),
  };
}

/** Decode the run_ids column. A value that is not a JSON array of strings reads as no runs. */
function parseRunIds(stored: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    // A corrupt run_ids column carries no usable ids; the next generation rewrites it.
    return [];
  }
  return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
}

/** Decode a JSON column; text that is not JSON is returned as it is (legacy free text). */
function decodeJsonColumn(stored: string): unknown {
  try {
    return JSON.parse(stored);
  } catch {
    return stored;
  }
}

/** Encode a content column once: a string is already JSON and is stored as-is; an array is encoded. */
function encodeColumn(value: string | readonly unknown[]): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}
