import type Database from 'better-sqlite3';
import type { ChildCheckpoint } from '../types/run-store.js';
import type {
  StrictV2Compatibility,
  StrictV2History,
  StrictV2Snapshot,
} from '../types/strict-v2-history.js';
import type {
  StrictV2GenerationContract,
  StrictV2PersistedGenerationPricingContract,
} from '../types/strict-v2-replay-contract.js';
import { strictV2Decode, strictV2Encode } from '../types/strict-v2-canonical.js';
import { adaptVerifiedStrictV2GenerationHistory } from './strict-v2-adapter-generations.js';
import { adaptExperimentalPersistedGenerationPricing } from './strict-v2-experimental-pricing-adapter.js';
import {
  validDirectSettlementCosts,
  validProxySettlementCosts,
} from '../types/strict-v2-settlement-cost.js';

type ChildStatus = 'completed' | 'stopped' | 'stopped_at_cap';
export interface StrictV2SettlementChild {
  id: string;
  status: ChildStatus | null;
}

export function strictV2SettlementReplay(
  db: Database.Database,
  rootId: string,
  replay: StrictV2GenerationContract,
  compatibility: StrictV2Compatibility,
  mode: 'mock' | 'direct' | 'proxy',
  generationPricing?: StrictV2PersistedGenerationPricingContract,
): { children: StrictV2SettlementChild[]; history: StrictV2History } {
  const { history, state } =
    generationPricing === undefined
      ? adaptVerifiedStrictV2GenerationHistory(db, rootId, compatibility, replay)
      : adaptExperimentalPersistedGenerationPricing(db, rootId, compatibility, generationPricing);
  const snapshot = strictV2Decode(history.snapshot) as StrictV2Snapshot;
  const provider = snapshot.run.provider;
  if (
    (mode === 'mock' &&
      (provider.provider !== 'mock' ||
        provider.model !== 'mock' ||
        provider.baseUrl !== '' ||
        provider.credentialScope !== '' ||
        strictV2Encode(provider.extraBody).json !== '{}' ||
        snapshot.pricing.inputUsdPerMillion !== 0 ||
        snapshot.pricing.outputUsdPerMillion !== 0 ||
        history.root.spendUsd !== 0 ||
        history.costs.some((cost) => cost.costUsd !== 0))) ||
    (mode === 'direct' &&
      (!['openai', 'anthropic'].includes(provider.provider) ||
        !('policy' in snapshot.pricing) ||
        !validDirectSettlementCosts(history))) ||
    (mode === 'proxy' &&
      (provider.provider !== 'litellm' || !validProxySettlementCosts(history))) ||
    strictV2Encode(snapshot.run.pricing).json !== strictV2Encode(snapshot.pricing).json ||
    !Number.isFinite(history.root.spendUsd) ||
    history.root.spendUsd < 0 ||
    state.status !== 'running' ||
    state.attempts.at(-1)?.state !== 'drained' ||
    state.calls.some((call) => call.state !== 'committed') ||
    state.children.size === 0
  )
    throw new Error('Strict v2 settlement history invalid');
  const children = [...state.children.values()].map((child: ChildCheckpoint) => {
    const status = child.terminal?.status ?? null;
    if (
      (status !== null &&
        status !== 'completed' &&
        status !== 'stopped' &&
        status !== 'stopped_at_cap') ||
      (status === null && child.openTurn !== null) ||
      child.openTurn?.actors.some(
        (actor) => actor.progress.state === 'dispatched' || actor.progress.state === 'uncertain',
      )
    )
      throw new Error('Strict v2 child is not terminal');
    return { id: child.childId, status };
  });
  return { children, history };
}
