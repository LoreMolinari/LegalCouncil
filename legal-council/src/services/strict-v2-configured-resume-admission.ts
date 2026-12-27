import type Database from 'better-sqlite3';
import { assertStrictV2Transaction } from '../db/strict-v2-connection.js';
import { admitExperimentalStrictV2 } from '../db/strict-v2-admission.js';
import { admitStrictV2Prespawn } from '../db/strict-v2-prespawn-admission.js';
import type { StrictV2Decision } from '../db/strict-v2-decisions.js';
import type { StrictV2ParentClaim } from '../db/strict-v2-parent-claim.js';
import { calculateCallCost } from '../engine/providers/cost.js';
import { validateStrictV2History } from '../engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../engine/strict-validator-v2-generations.js';
import type { StrictV2Snapshot } from '../types/strict-v2-history.js';
import type { StrictV2ProxyPricingPolicy } from '../engine/strict-v2-pricing.js';
import { environmentKey } from './credentials.js';
import { directPricing, proxyPricing, validateSettings } from './strict-http-settings.js';
import { checkStrictV2ConfiguredResumeSettings } from './strict-v2-configured-resume-settings.js';
import { adaptVerifiedStrictV2GenerationHistory } from './strict-v2-experimental.js';
import { prepareStrictV2ResumePreview } from './strict-v2-resume-preview.js';
import { readStrictV2AdmissionBudget } from './global-budget.js';

type Owner = { generation: number; processIdentity: string; handshakeNonceId: string };
type Binding = {
  engineRevision: 'strict-worker-v1';
  pricingVersion: 'token-v1';
  credentialScope: string;
};

function checkProxyRates(snapshot: StrictV2Snapshot, policy: StrictV2ProxyPricingPolicy): void {
  const modelId = snapshot.run.provider.model;
  const input = calculateCallCost({
    modelId,
    pricingDate: policy.validFrom,
    usage: { inputTokens: policy.maxInputTokens, outputTokens: 0, source: 'estimate' },
  }).inputCost;
  const output = calculateCallCost({
    modelId,
    pricingDate: policy.validFrom,
    usage: { inputTokens: policy.maxInputTokens, outputTokens: 1_000_000, source: 'estimate' },
  }).outputCost;
  if (
    snapshot.pricing.inputUsdPerMillion !== (input * 1_000_000) / policy.maxInputTokens ||
    snapshot.pricing.outputUsdPerMillion !== output
  )
    throw new Error('Strict v2 configured resume pricing incompatible');
}

export function checkStrictV2ConfiguredResume(
  db: Database.Database,
  rootId: string,
  generation: number,
  binding: Binding,
  phase: 'admission' | 'bound' = 'admission',
): void {
  const { state } = adaptVerifiedStrictV2GenerationHistory(db, rootId, binding);
  const snapshot = state.snapshot;
  const provider = snapshot.run.provider;
  const policy =
    provider.provider === 'litellm' ? proxyPricing(snapshot.run) : directPricing(snapshot.run);
  const today = new Date().toISOString().slice(0, 10);
  if (
    !Number.isSafeInteger(generation) ||
    generation < 2 ||
    state.attempts.at(-1)?.generation !== (phase === 'bound' ? generation : generation - 1) ||
    (phase === 'bound' && state.attempts.at(-1)?.state !== 'active') ||
    !policy ||
    today < policy.validFrom ||
    today > policy.validThrough
  )
    throw new Error('Strict v2 configured resume history incompatible');
  checkStrictV2ConfiguredResumeSettings(db, snapshot);
  validateSettings(snapshot.run, environmentKey(provider.provider));
  if (policy.version === 'proxy-estimate-v1') checkProxyRates(snapshot, policy);
}

/**
 * Reserve a configured continuation before spawning, using only freshly checked
 * settings and credential scope. An exact replay never returns the capability.
 */
export function admitStrictV2ConfiguredPrespawn(
  db: Database.Database,
  approval: StrictV2Decision['approval'],
  credentialScope: string,
  parentClaim?: StrictV2ParentClaim,
) {
  const terms = structuredClone(approval);
  const binding: Binding = {
    engineRevision: 'strict-worker-v1',
    pricingVersion: 'token-v1',
    credentialScope,
  };
  return admitStrictV2Prespawn(
    db,
    terms,
    {
      compatibility: binding,
      validate: validateStrictV2History,
      generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
      validateGenerations: validateStrictV2GenerationPolicy,
      parentClaim,
      precondition: (connection) => {
        assertStrictV2Transaction(connection);
        const preview = prepareStrictV2ResumePreview(connection, terms.rootId, binding);
        if (!preview.cleanBoundary || preview.previewToken !== terms.previewToken) return;
        const { state } = adaptVerifiedStrictV2GenerationHistory(connection, terms.rootId, binding);
        const generation = (state.attempts.at(-1)?.generation ?? 0) + 1;
        checkStrictV2ConfiguredResume(connection, terms.rootId, generation, binding);
      },
    },
    readStrictV2AdmissionBudget,
  );
}

export function admitStrictV2ConfiguredResume(
  db: Database.Database,
  approval: StrictV2Decision['approval'],
  owner: Owner,
  credentialScope: string,
  assertOwnership: () => void,
  startupIntentNonce?: string,
) {
  const terms = structuredClone(approval);
  const expected = structuredClone(owner);
  const binding: Binding = {
    engineRevision: 'strict-worker-v1',
    pricingVersion: 'token-v1',
    credentialScope,
  };
  return admitExperimentalStrictV2(
    db,
    terms,
    {
      startupIntentNonce,
      compatibility: binding,
      validate: validateStrictV2History,
      generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
      validateGenerations: validateStrictV2GenerationPolicy,
      owner: {
        processIdentity: expected.processIdentity,
        handshakeNonceId: expected.handshakeNonceId,
      },
      operationId: `configured-resume:${expected.handshakeNonceId}`,
      precondition: (connection) => {
        assertStrictV2Transaction(connection);
        assertOwnership();
        checkStrictV2ConfiguredResume(connection, terms.rootId, expected.generation, binding);
        assertOwnership();
      },
    },
    readStrictV2AdmissionBudget,
  );
}
