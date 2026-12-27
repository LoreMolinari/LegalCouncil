/**
 * The engine's run store over better-sqlite3. The engine talks only to the RunStore contract
 * (types/run-store.ts); this file is the one place engine writes reach the database. A transcript
 * entry's created_at is set to its timestamp (it used to stay empty for engine rows).
 */

import type Database from 'better-sqlite3';
import type { CostEvent, TranscriptEntry } from '../types/engine.js';
import type { CostRecord, LegacyRunStore, TranscriptAppend } from '../types/run-store.js';
import { listCostEventRows, insertCostEvent, sumCostEventsForRun } from './cost-events.js';
import { appendEngineTranscript, listEngineTranscriptRows } from './transcripts.js';

/** Write one transcript entry with the given timestamp and return nothing. */
function writeTranscriptRow(db: Database.Database, entry: TranscriptAppend, at: string): void {
  appendEngineTranscript(db, {
    id: entry.id,
    run_id: entry.run_id,
    actor: entry.actor,
    act_type: entry.actType,
    content: entry.content,
    is_ai_generated: entry.isAiGenerated,
    phase_id: entry.phaseId,
    turn_act: entry.turnAct,
    timestamp: at,
  });
}

export function createRunStore(db: Database.Database): LegacyRunStore {
  const timestamp = () => new Date().toISOString();
  /** Write one turn's cost event and its transcript entry in a single transaction. */
  const writeTurn = db.transaction((cost: CostRecord, entry: TranscriptAppend): void => {
    insertCostEvent(db, cost, timestamp());
    writeTranscriptRow(db, entry, timestamp());
  });

  return {
    appendTranscript(entry) {
      writeTranscriptRow(db, entry, timestamp());
    },

    readTranscript(runId): TranscriptEntry[] {
      return listEngineTranscriptRows(db, runId).map((r) => ({
        id: r.id,
        run_id: r.run_id,
        sequence_number: r.sequence_number,
        actor: r.actor,
        act_type: r.act_type,
        content: r.content,
        is_ai_generated: r.is_ai_generated === 1,
        phase_id: r.phase_id,
        turn_act: r.turn_act,
        timestamp: r.timestamp,
      }));
    },

    recordCost(event) {
      insertCostEvent(db, event, timestamp());
    },

    recordTurn(cost, entry) {
      writeTurn.immediate(cost, entry);
    },

    readCostEvents(runId): CostEvent[] {
      return listCostEventRows(db, runId).map((r) => ({
        timestamp: r.timestamp,
        provider: r.provider,
        model: r.model,
        cost_usd: r.cost_usd,
        input_tokens: r.input_tokens ?? undefined,
        output_tokens: r.output_tokens ?? undefined,
        total_tokens: r.total_tokens ?? undefined,
      }));
    },

    runSpend(runId) {
      return sumCostEventsForRun(db, runId);
    },
  };
}
