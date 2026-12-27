import type Database from 'better-sqlite3';
import { assertStrictV2Transaction } from '../db/strict-v2-connection.js';
import type { StrictV2Decision } from '../db/strict-v2-decisions.js';
import { admitExperimentalPricedStrictV2Prespawn } from '../db/strict-v2-prespawn-admission.js';
import { validateGenerationPricingEvidence } from '../engine/generation-pricing-evidence.js';
import { proposeGenerationPricing } from '../engine/generation-pricing-proposal.js';
import { findModelEntry } from '../engine/providers/models.js';
import {
  verifyHistoricalStrictV2Pricing,
  verifyStrictV2ProxyPricing,
} from '../engine/strict-v2-pricing.js';
import { verifyHistoricalStrictV2ProxyRates } from '../engine/strict-v2-proxy-pricing-history.js';
import { validateStrictV2History } from '../engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../engine/strict-validator-v2-generations.js';
import type { StrictV2PreviewGenerationPricingContract } from '../types/strict-v2-replay-contract.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { environmentKey } from './credentials.js';
import { primeProviderKeys, runOutputTokens } from './run-providers.js';
import { findProcedureForProfile } from './run-setup.js';
import { readConfig } from './settings.js';
import { deriveStrictProviderCredentialScope } from './strict-provider-credential-scope.js';
import { validateProviderSettings } from './strict-http-settings.js';
import { adaptVerifiedStrictV2GenerationHistory } from './strict-v2-experimental.js';
import { prepareStrictV2GenerationPricingPreview } from './strict-v2-resume-preview.js';
import { readStrictV2AdmissionBudget } from './global-budget.js';

const pricing: StrictV2PreviewGenerationPricingContract = {
  validateEvidence: (evidence, identity) =>
    validateGenerationPricingEvidence(evidence, identity).ok,
  verify: (history, binding, evidence) =>
    verifyStrictV2GenerationHistory(history, binding, {
      ...evidence,
      dates: [],
      verifyDate: () => false,
    }),
  validate: (history, binding, context, evidence) =>
    validateStrictV2GenerationPolicy(history, binding, context, {
      ...evidence,
      dates: [],
      verifyDate: () => false,
    }),
};

function configuredBinding(db: Database.Database) {
  const settings = readConfig(db);
  const provider = settings.default_provider.value;
  if (provider !== 'openai' && provider !== 'anthropic' && provider !== 'litellm')
    throw new Error('First priced admission requires a configured HTTP provider');
  const baseUrl =
    provider === 'openai'
      ? 'https://api.openai.com/v1'
      : provider === 'anthropic'
        ? 'https://api.anthropic.com/v1'
        : settings.litellm_base_url.value.trim();
  return {
    engineRevision: 'strict-worker-v1' as const,
    pricingVersion: 'token-v1' as const,
    credentialScope: deriveStrictProviderCredentialScope({
      provider,
      baseUrl,
      apiKey: environmentKey(provider),
    }),
  };
}

async function prime(db: Database.Database): Promise<void> {
  if (db.inTransaction) throw new Error('First priced admission requires no transaction');
  const provider = readConfig(db).default_provider.value;
  if (provider !== 'openai' && provider !== 'anthropic' && provider !== 'litellm')
    throw new Error('First priced admission requires a configured HTTP provider');
  await primeProviderKeys(db, provider);
}

function checkFirstGeneration(db: Database.Database, rootId: string) {
  const binding = configuredBinding(db);
  const { state } = adaptVerifiedStrictV2GenerationHistory(db, rootId, binding);
  if (state.attempts.length !== 1 || state.attempts[0]?.generation !== 1)
    throw new Error('First priced admission requires exactly one generation');
  const snapshot = state.snapshot;
  const provider = snapshot.run.provider;
  const settings = readConfig(db);
  const policy = snapshot.pricing.policy;
  const endpoint =
    provider.provider === 'openai'
      ? 'https://api.openai.com/v1'
      : provider.provider === 'anthropic'
        ? 'https://api.anthropic.com/v1'
        : settings.litellm_base_url.value.trim();
  if (
    !['openai', 'anthropic', 'litellm'].includes(provider.provider) ||
    settings.default_provider.value !== provider.provider ||
    settings.default_model.value.trim() !== provider.model ||
    provider.baseUrl !== endpoint ||
    provider.maxTokens !== runOutputTokens(provider.model) ||
    provider.maxTokensField !==
      (provider.provider === 'openai' ? 'max_completion_tokens' : 'max_tokens') ||
    provider.temperature !== null ||
    provider.timeoutMs !== 600000 ||
    strictV2Encode(provider.extraBody).json !==
      strictV2Encode(findModelEntry(provider.model)?.runRequest?.extraBody ?? {}).json ||
    strictV2Encode(snapshot.run.pricing).json !== strictV2Encode(snapshot.pricing).json ||
    strictV2Encode(
      findProcedureForProfile(snapshot.run.root.procedure_id, snapshot.run.root.profile),
    ).json !== strictV2Encode(snapshot.run.procedure).json ||
    !(verifyHistoricalStrictV2Pricing(policy) || verifyStrictV2ProxyPricing(policy)) ||
    policy.provider !== provider.provider ||
    policy.model !== provider.model ||
    policy.maxOutputTokens !== provider.maxTokens ||
    (policy.version === 'catalog-bound-v1' &&
      (policy.inputUsdPerMillion !== snapshot.pricing.inputUsdPerMillion ||
        policy.outputUsdPerMillion !== snapshot.pricing.outputUsdPerMillion)) ||
    (policy.version === 'proxy-estimate-v1' &&
      !verifyHistoricalStrictV2ProxyRates(policy, snapshot.pricing))
  )
    throw new Error('First priced admission configuration incompatible');
  validateProviderSettings(snapshot.run, environmentKey(provider.provider));
  return binding;
}

export async function prepareFirstPricedPrespawnPreview(db: Database.Database, rootId: string) {
  await prime(db);
  return db
    .transaction(() => {
      const binding = checkFirstGeneration(db, rootId);
      return prepareStrictV2GenerationPricingPreview(
        db,
        rootId,
        binding,
        new Date().toISOString().slice(0, 10),
      );
    })
    .deferred();
}

const rollback = Object.freeze({ kind: 'priced-admission-rollback' });

/**
 * Internal admission rehearsal. A matching proposal is deliberately blocked
 * before acceptance until priced recovery and settlement can release its cap.
 */
export async function admitFirstPricedPrespawn(
  db: Database.Database,
  approval: StrictV2Decision['approval'],
) {
  const terms = structuredClone(approval);
  await prime(db);
  const binding = configuredBinding(db);
  try {
    const result = admitExperimentalPricedStrictV2Prespawn(
      db,
      terms,
      {
        compatibility: binding,
        validate: validateStrictV2History,
        generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
        validateGenerations: validateStrictV2GenerationPolicy,
        precondition: (connection) => {
          assertStrictV2Transaction(connection);
          const current = checkFirstGeneration(connection, terms.rootId);
          if (current.credentialScope !== binding.credentialScope)
            throw new Error('First priced admission credential changed');
        },
      },
      {
        pricing,
        propose: (snapshot, rootId, generation, token) => {
          const result = proposeGenerationPricing(
            snapshot,
            rootId,
            generation,
            token,
            new Date().toISOString().slice(0, 10),
          );
          if (result.ok && result.previewToken === terms.previewToken) throw rollback;
          return result;
        },
      },
      readStrictV2AdmissionBudget,
    );
    return { status: 'recorded' as const, result };
  } catch (error) {
    if (error === rollback)
      return { status: 'blocked' as const, reason: 'priced_recovery_unavailable' as const };
    throw error;
  }
}
