import { strictV2Decode } from './strict-v2-canonical.js';
import {
  validStrictV2DirectDispatchBound,
  validStrictV2ProxyDispatchEstimate,
} from './strict-v2-dispatch.js';
import type { StrictV2History, StrictV2Snapshot } from './strict-v2-history.js';

export function validDirectSettlementCosts(history: StrictV2History): boolean {
  const snapshot = strictV2Decode(history.snapshot) as StrictV2Snapshot;
  const policy = snapshot.pricing.policy;
  if (!policy || typeof policy !== 'object') return false;
  const bounds = new Map<string, number>();
  for (const bytes of history.journal) {
    const entry = strictV2Decode(bytes) as {
      event: { type: string; callId?: string; bound?: unknown };
    };
    if (entry.event.type === 'dispatch') {
      if (!entry.event.callId || !validStrictV2DirectDispatchBound(entry.event.bound)) return false;
      bounds.set(entry.event.callId, entry.event.bound.costUpperBoundUsd);
    }
  }
  return history.costs.every((cost) => {
    const bound = bounds.get(cost.id);
    return (
      bound !== undefined &&
      cost.costUsd <= bound &&
      typeof cost.inputTokens === 'number' &&
      typeof cost.outputTokens === 'number' &&
      typeof policy.maxInputTokens === 'number' &&
      typeof policy.maxOutputTokens === 'number' &&
      cost.inputTokens <= policy.maxInputTokens &&
      cost.outputTokens <= policy.maxOutputTokens
    );
  });
}

/** Validates observed costs against proxy dispatch artifacts, never a charge bound. */
export function validProxySettlementCosts(history: StrictV2History): boolean {
  const snapshot = strictV2Decode(history.snapshot) as StrictV2Snapshot;
  const policy = snapshot.pricing.policy;
  if (!policy || typeof policy !== 'object' || policy.version !== 'proxy-estimate-v1') return false;
  const dispatches = new Set<string>();
  for (const bytes of history.journal) {
    const entry = strictV2Decode(bytes) as {
      event: { type: string; callId?: string; bound?: unknown };
    };
    if (entry.event.type === 'dispatch') {
      if (
        !entry.event.callId ||
        dispatches.has(entry.event.callId) ||
        !validStrictV2ProxyDispatchEstimate(entry.event.bound)
      )
        return false;
      dispatches.add(entry.event.callId);
    }
  }
  return history.costs.every(
    (cost) =>
      dispatches.has(cost.id) &&
      typeof cost.inputTokens === 'number' &&
      Number.isSafeInteger(cost.inputTokens) &&
      cost.inputTokens >= 0 &&
      typeof cost.outputTokens === 'number' &&
      Number.isSafeInteger(cost.outputTokens) &&
      cost.outputTokens >= 0 &&
      typeof policy.maxInputTokens === 'number' &&
      typeof policy.maxOutputTokens === 'number' &&
      cost.inputTokens <= policy.maxInputTokens &&
      cost.outputTokens <= policy.maxOutputTokens &&
      Number.isFinite(cost.costUsd) &&
      cost.costUsd >= 0,
  );
}
