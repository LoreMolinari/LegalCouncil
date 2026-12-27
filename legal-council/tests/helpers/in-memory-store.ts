/**
 * A plain in-memory RunStore for engine tests. It holds rows in arrays and assigns the
 * same sequence numbers and timestamps as the database implementation. No SQL is involved.
 */

import type { CostEvent, TranscriptEntry } from '../../src/types/engine.js';
import type { CostRecord, LegacyRunStore, TranscriptAppend } from '../../src/types/run-store.js';

interface StoredCost extends CostEvent {
  run_id: string;
}

export class InMemoryRunStore implements LegacyRunStore {
  private transcript: TranscriptEntry[] = [];
  private costs: StoredCost[] = [];

  appendTranscript(entry: TranscriptAppend): void {
    const next =
      this.transcript
        .filter((row) => row.run_id === entry.run_id)
        .reduce((max, row) => Math.max(max, row.sequence_number), 0) + 1;
    this.transcript.push({
      id: entry.id,
      run_id: entry.run_id,
      sequence_number: next,
      actor: entry.actor,
      act_type: entry.actType,
      content: entry.content,
      is_ai_generated: entry.isAiGenerated,
      phase_id: entry.phaseId,
      turn_act: entry.turnAct,
      timestamp: new Date().toISOString(),
    });
  }

  readTranscript(runId: string): TranscriptEntry[] {
    return this.transcript
      .filter((row) => row.run_id === runId)
      .sort((a, b) => a.sequence_number - b.sequence_number);
  }

  recordCost(event: CostRecord): void {
    const inputTokens = event.inputTokens;
    const outputTokens = event.outputTokens;
    this.costs.push({
      run_id: event.runId,
      timestamp: new Date().toISOString(),
      provider: event.provider,
      model: event.model,
      cost_usd: event.costUsd,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: (inputTokens ?? 0) + (outputTokens ?? 0),
    });
  }

  recordTurn(cost: CostRecord, entry: TranscriptAppend): void {
    this.recordCost(cost);
    this.appendTranscript(entry);
  }

  readCostEvents(runId: string): CostEvent[] {
    return this.costs
      .filter((row) => row.run_id === runId)
      .map(({ run_id: _runId, ...event }) => event)
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }

  runSpend(runId: string): number {
    return this.costs
      .filter((row) => row.run_id === runId)
      .reduce((sum, row) => sum + row.cost_usd, 0);
  }
}
