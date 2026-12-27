// ─── Transcript Writer and Cost Tracker ──────────────────────────────────────
// The engine's two writers over the run store (types/run-store.ts). They hold no SQL: the store owns
// storage, sequence numbers and timestamps. Entries are appended, never changed.

import type { CostEvent, TranscriptActType, TranscriptEntry } from '../types/engine.js';
import type { LegacyRunStore } from '../types/run-store.js';

// ── Transcript Writer ────────────────────────────────────────────────────────

export class TranscriptWriter {
  constructor(private readonly store: LegacyRunStore) {}

  /** Append one act of the simulation. */
  append(params: {
    id: string;
    run_id: string;
    actor: string;
    actType: TranscriptActType;
    content: string;
    isAiGenerated: boolean;
    phaseId: string;
    turnAct: string;
  }): void {
    this.store.appendTranscript(params);
  }

  /** The full transcript of a run, in sequence order. */
  getTranscript(runId: string): TranscriptEntry[] {
    return this.store.readTranscript(runId);
  }
}

// ── Cost Tracking ────────────────────────────────────────────────────────────

export class CostTracker {
  constructor(private readonly store: LegacyRunStore) {}

  /** Record the cost of one provider call. */
  record(params: {
    id: string;
    runId: string;
    provider: string;
    model: string;
    costUsd: number;
    inputTokens?: number;
    outputTokens?: number;
  }): void {
    this.store.recordCost(params);
  }

  /** Total spend recorded for a run. */
  getRunSpend(runId: string): number {
    return this.store.runSpend(runId);
  }

  /** Every cost event recorded for a run. */
  getEvents(runId: string): CostEvent[] {
    return this.store.readCostEvents(runId);
  }

  /** Whether the spend has reached the cap. */
  checkCap(runId: string, capUsd: number): { exceeded: boolean; current: number } {
    const current = this.getRunSpend(runId);
    return { exceeded: current >= capUsd, current };
  }
}
