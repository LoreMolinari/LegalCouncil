import type { StrictV2Compatibility, StrictV2ReplayState } from '../types/strict-v2-history.js';
import type {
  StrictV2FinalSettlementInput,
  StrictV2FinalSettlementReceipt,
  StrictV2FinalStatus,
  StrictV2PricedFinalSettlementReceipt,
} from '../types/strict-v2-settlement.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { verifyStrictV2TerminalGenerationHistory } from './strict-validator-v2-generations.js';
import type { StrictV2GenerationPricingReplayContext } from './strict-validator-v2-generation-pricing.js';
import { strictV2PricingEvidenceCommitment } from '../types/strict-v2-pricing-commitment.js';
import {
  validDirectSettlementCosts,
  validProxySettlementCosts,
} from '../types/strict-v2-settlement-cost.js';

function insist(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid strict v2 final settlement');
}

function childrenFromState(state: StrictV2ReplayState): StrictV2FinalSettlementReceipt['children'] {
  return [...state.children.values()]
    .map((child) => {
      const status = child.terminal?.status;
      insist(status === 'completed' || status === 'stopped' || status === 'stopped_at_cap');
      return { id: child.childId, status };
    })
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

function finalStatus(children: StrictV2FinalSettlementReceipt['children']): StrictV2FinalStatus {
  return children.some((child) => child.status === 'stopped_at_cap')
    ? 'stopped_at_cap'
    : children.some((child) => child.status === 'stopped')
      ? 'stopped'
      : 'completed';
}

function settlementPricingValid(
  state: StrictV2ReplayState,
  history: StrictV2FinalSettlementInput['history'],
  spendUsd: number,
): boolean {
  const provider = state.snapshot.run.provider;
  return (
    (provider.provider === 'mock' &&
      provider.model === 'mock' &&
      provider.baseUrl === '' &&
      provider.credentialScope === '' &&
      strictV2Encode(provider.extraBody).json === '{}' &&
      state.snapshot.pricing.inputUsdPerMillion === 0 &&
      state.snapshot.pricing.outputUsdPerMillion === 0 &&
      spendUsd === 0 &&
      history.costs.every((cost) => cost.costUsd === 0)) ||
    (['openai', 'anthropic'].includes(provider.provider) &&
      'policy' in state.snapshot.pricing &&
      validDirectSettlementCosts(history)) ||
    (provider.provider === 'litellm' && validProxySettlementCosts(history))
  );
}

/** Verify a receipt against complete terminal replay, not worker provenance or authorization. */
export function verifyStrictV2FinalSettlement(
  input: StrictV2FinalSettlementInput,
  compatibility: StrictV2Compatibility,
): StrictV2FinalSettlementReceipt {
  const { history, receipt } = input;
  const state = verifyStrictV2TerminalGenerationHistory(history, compatibility);
  validateSettlementState(history, receipt, state);
  return structuredClone(receipt);
}

function validateSettlementState(
  history: StrictV2FinalSettlementInput['history'],
  receipt: StrictV2FinalSettlementReceipt,
  state: StrictV2ReplayState,
): void {
  const attempt = state.attempts.at(-1);
  const children = childrenFromState(state);
  insist(
    strictV2Encode(Object.keys(receipt).sort()).json ===
      strictV2Encode([
        'capUsd',
        'children',
        'completedAt',
        'generation',
        'handshakeNonceId',
        'historySha256',
        'processIdentity',
        'rootId',
        'rootRevision',
        'spendUsd',
        'status',
        'version',
        'workerPid',
      ]).json &&
      receipt.version === 1 &&
      receipt.rootId === history.root.id &&
      receipt.rootRevision === history.root.revision &&
      receipt.historySha256 === strictV2Encode(history).sha256 &&
      receipt.capUsd === history.root.capUsd &&
      Number.isFinite(receipt.capUsd) &&
      receipt.capUsd > 0 &&
      Number.isFinite(receipt.spendUsd) &&
      receipt.spendUsd >= 0 &&
      receipt.spendUsd === history.root.spendUsd &&
      attempt &&
      receipt.generation === attempt.generation &&
      receipt.workerPid === attempt.ownerPid &&
      receipt.processIdentity === attempt.processIdentity &&
      typeof receipt.handshakeNonceId === 'string' &&
      receipt.handshakeNonceId.length > 0 &&
      typeof receipt.completedAt === 'string' &&
      receipt.completedAt.length > 0 &&
      children.length > 0 &&
      strictV2Encode(receipt.children).json === strictV2Encode(children).json &&
      receipt.status === finalStatus(children) &&
      settlementPricingValid(state, history, receipt.spendUsd) &&
      strictV2Encode(state.snapshot.run.pricing).json ===
        strictV2Encode(state.snapshot.pricing).json,
  );
}

export function verifyStrictV2PricedFinalSettlement(
  input: {
    history: StrictV2FinalSettlementInput['history'];
    receipt: StrictV2PricedFinalSettlementReceipt;
  },
  compatibility: StrictV2Compatibility,
  pricing: StrictV2GenerationPricingReplayContext,
): StrictV2PricedFinalSettlementReceipt {
  const { history, receipt } = input;
  insist(
    receipt.version === 2 &&
      pricing.dates.length === 0 &&
      /^[0-9a-f]{64}$/.test(receipt.durableEvidenceSha256) &&
      receipt.pricingEvidenceSha256 ===
        strictV2PricingEvidenceCommitment(pricing.records, pricing.markers),
  );
  const state = verifyStrictV2TerminalGenerationHistory(history, compatibility, pricing);
  const {
    pricingEvidenceSha256: _commitment,
    durableEvidenceSha256: _durable,
    version: _version,
    ...rest
  } = receipt;
  const legacyReceipt: StrictV2FinalSettlementReceipt = { ...rest, version: 1 };
  validateSettlementState(history, legacyReceipt, state);
  return structuredClone(receipt);
}
