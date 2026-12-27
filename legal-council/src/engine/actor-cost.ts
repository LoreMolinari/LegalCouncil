import { randomUUID } from 'node:crypto';
import type { CostRecord } from '../types/run-store.js';
import type { CostEvent, RunConfig } from '../types/engine.js';

/** Construct accounting data separately from persistence and notification. */
export function actorCost(
  config: RunConfig,
  resolution: { costUsd: number; tokens?: { input: number; output: number } },
  providerName: string,
  model?: string,
): CostRecord {
  const slash = providerName.lastIndexOf('/');
  return {
    id: `cost-${randomUUID()}`,
    runId: config.id,
    provider: slash >= 0 ? providerName.slice(0, slash) : providerName,
    model: model ?? providerName,
    costUsd: resolution.costUsd,
    inputTokens: resolution.tokens?.input,
    outputTokens: resolution.tokens?.output,
  };
}

export function costNotification(record: CostRecord): CostEvent {
  return {
    timestamp: new Date().toISOString(),
    provider: record.provider,
    model: record.model,
    cost_usd: record.costUsd,
    input_tokens: record.inputTokens,
    output_tokens: record.outputTokens,
    total_tokens:
      record.inputTokens !== undefined && record.outputTokens !== undefined
        ? record.inputTokens + record.outputTokens
        : undefined,
  };
}
