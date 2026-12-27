/**
 * Read side of the `transcripts` table. The engine writes transcripts through its
 * own store port (see engine/); the reads here are the AI-transcript listing used by
 * insights and the run-view pages.
 */

import Database from 'better-sqlite3';
import { Transcript, ActType } from './types.js';
import { legacyWrite } from './legacy-write-guard.js';
import { isoTimestamp } from './utils.js';

/** Every column of a transcript row, in the order `toTranscript` reads them. */
export const TRANSCRIPT_COLUMNS =
  'id, run_id, sequence_number, actor, act_type, content, is_ai_generated, phase_id, turn_act, timestamp, created_at';

/** A `transcripts` row as SQLite returns it (booleans are 0/1). */
export interface TranscriptRow {
  id: string;
  run_id: string;
  sequence_number: number;
  actor: string;
  act_type: ActType;
  content: string;
  is_ai_generated: number;
  phase_id: string;
  turn_act: string;
  timestamp: string;
  created_at: string;
}

/** The one mapper from a stored transcript row to a Transcript. */
export function toTranscript(row: TranscriptRow): Transcript {
  return {
    id: row.id,
    run_id: row.run_id,
    sequence_number: row.sequence_number,
    actor: row.actor,
    act_type: row.act_type,
    content: row.content,
    is_ai_generated: row.is_ai_generated === 1,
    phase_id: row.phase_id,
    turn_act: row.turn_act,
    timestamp: isoTimestamp(row.timestamp),
    created_at: isoTimestamp(row.created_at),
  };
}

/**
 * Get AI-generated transcript entries only.
 */
export function listAiTranscripts(db: Database.Database, runId: string): Transcript[] {
  const rows = db
    .prepare(
      `SELECT ${TRANSCRIPT_COLUMNS} FROM transcripts WHERE run_id = ? AND is_ai_generated = 1 ORDER BY sequence_number ASC`,
    )
    .all(runId) as TranscriptRow[];
  return rows.map(toTranscript);
}

/** Row of the engine's transcript read (every column the engine's TranscriptEntry carries). */
interface EngineTranscriptRow {
  id: string;
  run_id: string;
  sequence_number: number;
  actor: string;
  act_type: ActType;
  content: string;
  is_ai_generated: number;
  phase_id: string;
  turn_act: string;
  timestamp: string;
}

/** Append one engine entry; its sequence number is the run's next number. */
export function appendEngineTranscript(
  db: Database.Database,
  entry: {
    id: string;
    run_id: string;
    actor: string;
    act_type: ActType;
    content: string;
    is_ai_generated: boolean;
    phase_id: string;
    turn_act: string;
    timestamp: string;
  },
): void {
  legacyWrite(db, [entry.run_id], () => {
    const { next } = db
      .prepare(
        'SELECT COALESCE(MAX(sequence_number), 0) + 1 AS next FROM transcripts WHERE run_id = ?',
      )
      .get(entry.run_id) as { next: number };
    db.prepare(
      `INSERT INTO transcripts (id, run_id, sequence_number, actor, act_type, content, is_ai_generated, phase_id, turn_act, timestamp, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.id,
      entry.run_id,
      next,
      entry.actor,
      entry.act_type,
      entry.content,
      entry.is_ai_generated ? 1 : 0,
      entry.phase_id,
      entry.turn_act,
      entry.timestamp,
      entry.timestamp,
    );
  });
}

/** The entries of exactly this run id, in sequence order. */
export function listEngineTranscriptRows(
  db: Database.Database,
  runId: string,
): EngineTranscriptRow[] {
  return db
    .prepare(
      `SELECT id, run_id, sequence_number, actor, act_type, content, is_ai_generated, phase_id, turn_act, timestamp
       FROM transcripts WHERE run_id = ? ORDER BY sequence_number ASC`,
    )
    .all(runId) as EngineTranscriptRow[];
}
