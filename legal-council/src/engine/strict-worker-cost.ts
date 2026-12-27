import type { CostRecord, RunSnapshot } from '../types/run-store.js';
import type { AgentCallResult } from './providers/types.js';
import type { StrictTransportResult } from './strict-worker.js';

/** A numeric amount may be a lower bound; only the transport can confirm completeness. */
export function strictCostRecord(
  snapshot: RunSnapshot,
  childId: string,
  callId: string,
  source: unknown,
): CostRecord | null {
  if (!source || typeof source !== 'object') return null;
  let costUsd: unknown;
  try {
    costUsd = (source as Pick<AgentCallResult, 'costUsd'>).costUsd;
  } catch {
    return null;
  }
  if (typeof costUsd !== 'number' || !Number.isFinite(costUsd) || costUsd < 0) return null;
  const cost: CostRecord = {
    id: callId,
    runId: childId,
    provider: snapshot.provider.provider,
    model: snapshot.provider.model,
    costUsd,
  };
  try {
    const tokens = (source as Pick<AgentCallResult, 'tokens'>).tokens;
    if (Number.isSafeInteger(tokens?.input) && tokens!.input! >= 0)
      cost.inputTokens = tokens!.input;
    if (Number.isSafeInteger(tokens?.output) && tokens!.output! >= 0)
      cost.outputTokens = tokens!.output;
  } catch {
    // Preserve the known cost even when token metadata is malformed.
  }
  return cost;
}

export function strictCostComplete(raw: StrictTransportResult, cost: CostRecord | null): boolean {
  try {
    return cost !== null && raw.costComplete === true;
  } catch {
    return false;
  }
}
