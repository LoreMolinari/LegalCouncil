/**
 * Test-only writers for tables whose production write path lives elsewhere.
 *
 * Transcripts are written by the engine through its store port; tests that need
 * AI-transcript rows (insights, the transcript read path) seed them here. The
 * sequence number is assigned the same way the store does: MAX + 1 per run.
 */

import type Database from 'better-sqlite3';
import { openTestDb, resetDb } from '../../src/db/index.js';
import type { ActType } from '../../src/db/types.js';
import { generateUuid } from '../../src/db/utils.js';

export interface TranscriptFixture {
  id?: string;
  run_id: string;
  actor: string;
  act_type: ActType;
  content: string;
  is_ai_generated: boolean;
}

export function appendTranscriptFixture(db: Database.Database, input: TranscriptFixture): string {
  const id = input.id ?? generateUuid();
  const { max_seq } = db
    .prepare(
      'SELECT COALESCE(MAX(sequence_number), 0) AS max_seq FROM transcripts WHERE run_id = ?',
    )
    .get(input.run_id) as { max_seq: number };
  db.prepare(
    `INSERT INTO transcripts (id, run_id, sequence_number, actor, act_type, content, is_ai_generated, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
  ).run(
    id,
    input.run_id,
    max_seq + 1,
    input.actor,
    input.act_type,
    input.content,
    input.is_ai_generated ? 1 : 0,
  );
  return id;
}

/**
 * A new, empty in-memory database with the schema applied. This is the only database a data-layer
 * test should open: it cannot touch a file, so it cannot touch the user's database (CONTRIBUTING.md).
 */
export function freshTestDb(): Database.Database {
  resetDb();
  return openTestDb();
}
