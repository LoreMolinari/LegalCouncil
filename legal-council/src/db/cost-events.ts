/**
 * The `cost_events` table: one row per provider call, written while a run executes. Created by
 * migration 7; read and summed here for the run store and for run spend.
 */

import type Database from 'better-sqlite3';
import type { CostRecord } from '../types/run-store.js';
import { legacyWrite } from './legacy-write-guard.js';
import { assertStrictV2Transaction } from './strict-v2-connection.js';

/** A cost event as stored. Token counts are null when the provider did not report them. */
interface CostEventRow {
  id: string;
  run_id: string;
  timestamp: string;
  provider: string;
  model: string;
  cost_usd: number;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
}

export function insertCostEvent(db: Database.Database, event: CostRecord, timestamp: string): void {
  legacyWrite(db, [event.runId], () => {
    const inputTokens = event.inputTokens ?? null;
    const outputTokens = event.outputTokens ?? null;
    db.prepare(
      `INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd, input_tokens, output_tokens, total_tokens)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      event.id,
      event.runId,
      timestamp,
      event.provider,
      event.model,
      event.costUsd,
      inputTokens,
      outputTokens,
      inputTokens === null || outputTokens === null ? null : inputTokens + outputTokens,
    );
  });
}

/** Marks a cost event that no provider reported: a released run counts its full cap as spent. */
const CONSERVATIVE_CHARGE_PROVIDER = 'conservative-charge';

/** Caller owns the strict release transaction; `legacyWrite` refuses strict runs by design. */
export function insertConservativeCharge(
  db: Database.Database,
  runId: string,
  costUsd: number,
  timestamp: string,
): void {
  assertStrictV2Transaction(db);
  db.prepare(
    `INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd)
     VALUES (?, ?, ?, ?, 'released-reservation', ?)`,
  ).run(
    `${CONSERVATIVE_CHARGE_PROVIDER}:${runId}`,
    runId,
    timestamp,
    CONSERVATIVE_CHARGE_PROVIDER,
    costUsd,
  );
}

/** The cost events of exactly this run id, oldest first. */
export function listCostEventRows(db: Database.Database, runId: string): CostEventRow[] {
  return db
    .prepare(
      `SELECT id, run_id, timestamp, provider, model, cost_usd, input_tokens, output_tokens, total_tokens
       FROM cost_events WHERE run_id = ? ORDER BY timestamp ASC`,
    )
    .all(runId) as CostEventRow[];
}

/** Total cost of exactly this run id. */
export function sumCostEventsForRun(db: Database.Database, runId: string): number {
  const row = db
    .prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM cost_events WHERE run_id = ?')
    .get(runId) as { total: number };
  return Number(row.total);
}
