import type { StrictV2Compatibility, StrictV2History } from '../types/strict-v2-history.js';
import type {
  StrictV2GenerationPolicy,
  StrictV2PreviewGenerationPricingContract,
  StrictV2VerifiedGenerationPricing,
  StrictV2WorkerGenerationPricingContract,
} from '../types/strict-v2-replay-contract.js';

export function checkStrictV2GenerationPolicy(
  policy: StrictV2GenerationPolicy | undefined,
  history: StrictV2History,
  compatibility: StrictV2Compatibility,
  mode: 'preview' | 'active' | 'in-flight',
): void {
  if (typeof policy !== 'function') throw new Error('Missing strict v2 generation policy');
  const result = policy(structuredClone(history), structuredClone(compatibility), { mode });
  checkResult(result, history);
}

export function checkStrictV2PreviewPricingPolicy(
  contract: StrictV2PreviewGenerationPricingContract,
  history: StrictV2History,
  compatibility: StrictV2Compatibility,
  pricing: StrictV2VerifiedGenerationPricing,
): void {
  if (typeof contract.validate !== 'function')
    throw new Error('Missing strict v2 generation pricing policy');
  const result = contract.validate(
    structuredClone(history),
    structuredClone(compatibility),
    { mode: 'preview' },
    structuredClone(pricing),
  );
  checkResult(result, history);
}

export function checkStrictV2WorkerPricingPolicy(
  contract: StrictV2WorkerGenerationPricingContract,
  history: StrictV2History,
  compatibility: StrictV2Compatibility,
  mode: 'active' | 'in-flight',
  pricing: StrictV2VerifiedGenerationPricing,
): void {
  if (typeof contract.validate !== 'function')
    throw new Error('Missing strict v2 generation pricing policy');
  const result = contract.validate(
    structuredClone(history),
    structuredClone(compatibility),
    { mode },
    structuredClone(pricing),
  );
  checkResult(result, history);
}

function checkResult(result: { ok: boolean; spendUsd?: number }, history: StrictV2History): void {
  if (
    result?.ok !== true ||
    typeof result.spendUsd !== 'number' ||
    !Number.isFinite(result.spendUsd) ||
    result.spendUsd < 0 ||
    result.spendUsd !== history.root.spendUsd
  )
    throw new Error('Invalid strict v2 generation policy');
}
