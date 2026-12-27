import type { RunSnapshot } from '../types/run-store.js';
import type { GenerationPricingEvidence } from '../types/generation-pricing-evidence.js';
import type { StrictV2Snapshot } from '../types/strict-v2-history.js';
import type Database from 'better-sqlite3';
import type { AgentCallParams } from '../engine/providers/types.js';
import type {
  StrictBoundTransport,
  StrictTransportResult,
} from '../engine/strict-worker-contract.js';
import { strictHttpRequest } from '../engine/strict-http-request.js';
import { ChatCompletionError } from '../engine/chat-stream.js';
import { buildAgentSystemPrompt } from '../engine/turn-resolution.js';
import {
  boundStrictV2Pricing,
  type StrictV2BoundedPricingPolicy,
  type StrictV2PricingPolicy,
} from '../engine/strict-v2-pricing.js';
import {
  createGenerationPricingEvidence,
  validateGenerationPricingEvidence,
} from '../engine/generation-pricing-evidence.js';
import { strictV2Decode, strictV2Encode } from '../types/strict-v2-canonical.js';
import {
  directPricing,
  proxyPricing,
  validateProviderSettings,
  validateSettings,
  type FrozenPricing,
} from './strict-http-settings.js';
import { preparedRequests, type PreparedRequest } from './strict-http-prepared-requests.js';
import { parseStrictHttpResult, type PricingWindow } from './strict-http-response.js';
import { adaptExperimentalPersistedGenerationPricing } from './strict-v2-experimental-pricing.js';

interface StrictOwnedHttpTransport extends StrictBoundTransport {
  close(): Promise<void>;
}

interface StrictPreparedHttpTransport {
  prepare(
    params: Readonly<AgentCallParams>,
    inputBound: Readonly<{ tokensPerByte: number; framingTokens: number }>,
  ): Readonly<PreparedRequest>;
  callPrepared(request: Readonly<PreparedRequest>): Promise<StrictTransportResult>;
  drain(): Promise<void>;
  close(): Promise<void>;
}

function send(
  provider: RunSnapshot['provider'],
  pricing: FrozenPricing,
  policy: StrictV2PricingPolicy | undefined,
  apiKey: string | undefined,
  params: AgentCallParams,
): Promise<StrictTransportResult> {
  const date = new Date().toISOString().slice(0, 10);
  if (policy && !boundStrictV2Pricing(policy, date).ok)
    return Promise.reject(new Error('Strict direct-provider pricing policy unavailable'));
  const body = JSON.stringify({
    model: provider.model,
    messages: [
      { role: 'system', content: buildAgentSystemPrompt(params.role, params.schema ?? '') },
      { role: 'user', content: params.prompt },
    ],
    ...(provider.temperature === null ? {} : { temperature: provider.temperature }),
    [provider.maxTokensField]: provider.maxTokens,
    ...provider.extraBody,
  });
  return sendBody(provider, pricing, policy, apiKey, date, {
    url: `${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`,
    body,
  });
}

function sendBody(
  provider: RunSnapshot['provider'],
  pricing: FrozenPricing,
  policy: StrictV2PricingPolicy | undefined,
  apiKey: string | undefined,
  date: string,
  request: Readonly<{ url: string; body: string }>,
  preparedBound?: Readonly<{ inputTokenUpperBound: number; costUpperBoundUsd: number | null }>,
  proxyWindow?: PricingWindow,
  signal?: AbortSignal,
): Promise<StrictTransportResult> {
  return strictHttpRequest({
    url: request.url,
    body: request.body,
    apiKey,
    timeoutMs: provider.timeoutMs,
    signal,
  }).then((response) => {
    if (response.status < 200 || response.status >= 300)
      throw new ChatCompletionError(
        'strict provider',
        `Provider returned HTTP ${response.status}`,
        response.status,
        response.reportedCost,
      );
    return parseStrictHttpResult(
      response.body,
      pricing,
      response.reportedCost,
      provider.maxTokens,
      policy,
      date,
      preparedBound,
      proxyWindow,
    );
  });
}

/**
 * Experimental exact-byte handoff only. A prepared request is accepted once,
 * only by the transport that created it, and only inside its frozen pricing window. Proxy
 * costs are observed-usage estimates, not invoice proof or charge bounds;
 * routing, retries and unknown charges remain outside local control. The
 * caller's token assumptions and budget authority remain unverified.
 */
export function bindStrictPreparedHttpTransport(
  snapshot: Readonly<RunSnapshot>,
  apiKey?: string,
  signal?: AbortSignal,
): StrictPreparedHttpTransport {
  validateSettings(snapshot, apiKey);
  const provider = structuredClone(snapshot.provider);
  const pricing = structuredClone(snapshot.pricing) as FrozenPricing;
  const sourcePolicy =
    provider.provider === 'litellm' ? proxyPricing(snapshot) : directPricing(snapshot);
  if (!sourcePolicy) throw new Error('Strict prepared transport requires frozen provider pricing');
  return bindPrepared(provider, pricing, sourcePolicy, apiKey, signal);
}

/**
 * Experimental persisted-generation binding, not admission or dispatch authority.
 * Callers must independently enforce ownership, reservation and lifecycle gates.
 */
export function bindStrictPreparedHttpTransportForGeneration(
  db: Database.Database,
  rootId: string,
  generation: number,
  credentialScope: string,
  apiKey?: string,
  signal?: AbortSignal,
): StrictPreparedHttpTransport {
  if (db.inTransaction || !Number.isSafeInteger(generation) || generation < 2)
    throw new Error('Generation pricing transport unavailable');
  const adapted = adaptExperimentalPersistedGenerationPricing(db, rootId, {
    engineRevision: 'strict-worker-v1',
    pricingVersion: 'token-v1',
    credentialScope,
  });
  const state = adapted.state;
  const attempt = state.attempts.at(-1);
  const records = adapted.records.filter((record) => record.generation === generation);
  if (
    state.status !== 'running' ||
    state.snapshot.run.root.id !== rootId ||
    attempt?.generation !== generation ||
    attempt.state !== 'active' ||
    records.length !== 1 ||
    state.calls.some((call) => call.state === 'dispatched')
  )
    throw new Error('Generation pricing transport unavailable');
  const snapshot = state.snapshot.run;
  validateProviderSettings(snapshot, apiKey);
  const selected = validateGenerationPricingEvidence(strictV2Decode(records[0]!.evidence), {
    rootId,
    generation,
  });
  if (!selected.ok) throw new Error('Generation pricing transport unavailable');
  const evidence = selected.value;
  const policy = evidence.policy;
  const launchPolicy = state.snapshot.pricing.policy;
  validateGenerationPolicy(snapshot, policy, launchPolicy, evidence, rootId, generation);
  const pricing = evidence.kind === 'catalog-bound' ? evidence.policy : evidence.rates;
  return bindPrepared(snapshot.provider, pricing, policy, apiKey, signal);
}

function validateGenerationPolicy(
  snapshot: RunSnapshot,
  policy: StrictV2BoundedPricingPolicy,
  launchPolicy: StrictV2Snapshot['pricing']['policy'],
  evidence: GenerationPricingEvidence,
  rootId: string,
  generation: number,
): void {
  if (
    policy.provider !== snapshot.provider.provider ||
    policy.model !== snapshot.provider.model ||
    policy.maxOutputTokens !== snapshot.provider.maxTokens ||
    !launchPolicy ||
    policy.maxInputTokens !== launchPolicy.maxInputTokens ||
    policy.maxOutputTokens !== launchPolicy.maxOutputTokens ||
    policy.cacheMode !== launchPolicy.cacheMode ||
    policy.validFrom !== new Date().toISOString().slice(0, 10)
  )
    throw new Error('Generation pricing transport unavailable');
  const current = createGenerationPricingEvidence(
    { rootId, generation },
    {
      provider: policy.provider,
      model: policy.model,
      validFrom: policy.validFrom,
      validThrough: policy.validThrough,
      maxInputTokens: policy.maxInputTokens,
      maxOutputTokens: policy.maxOutputTokens,
      cacheMode: policy.cacheMode,
    },
  );
  if (!current.ok || strictV2Encode(current.value).json !== strictV2Encode(evidence).json)
    throw new Error('Generation pricing transport unavailable');
}

function bindPrepared(
  sourceProvider: RunSnapshot['provider'],
  sourcePricing: FrozenPricing,
  sourcePolicy: StrictV2BoundedPricingPolicy,
  apiKey?: string,
  signal?: AbortSignal,
): StrictPreparedHttpTransport {
  const provider = structuredClone(sourceProvider);
  const pricing = structuredClone(sourcePricing);
  const policy = structuredClone(sourcePolicy);
  const prepared = preparedRequests(provider, policy);
  let pending: Promise<StrictTransportResult> | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  async function drain(): Promise<void> {
    const current = pending;
    if (!current) return;
    try {
      await current;
    } catch {
      // The request failure is reported by callPrepared; drain confirms local cleanup.
    } finally {
      if (pending === current) pending = undefined;
    }
  }
  return {
    prepare(params, inputBound) {
      if (closed) throw new Error('Strict transport closed');
      return prepared.issue(params, inputBound);
    },
    callPrepared(request) {
      if (closed) return Promise.reject(new Error('Strict transport closed'));
      if (pending) return Promise.reject(new Error('Strict transport already has an active call'));
      const error = prepared.consume(request);
      if (error) return Promise.reject(error);
      pending = sendBody(
        provider,
        pricing,
        policy.provider === 'litellm' ? undefined : policy,
        apiKey,
        request.date,
        request,
        request,
        policy.provider === 'litellm' ? policy : undefined,
        signal,
      );
      return pending;
    },
    drain,
    close() {
      closed = true;
      closing ??= drain();
      return closing;
    },
  };
}

/**
 * Isolated HTTP binding. The caller must resolve the actual credential before
 * binding. costComplete means a completed direct response has validated usage
 * and pricing for a complete observed-usage estimate, not a reconciled invoice.
 * Proxy pricing is not verified, and a reported proxy cost cannot establish
 * completeness. Neither token limits nor local socket closure prove a
 * provider's charges. This does not authorize launch.
 */
export function bindStrictHttpTransport(
  snapshot: Readonly<RunSnapshot>,
  apiKey?: string,
): StrictOwnedHttpTransport {
  validateSettings(snapshot, apiKey);
  const provider = structuredClone(snapshot.provider);
  const pricing = structuredClone(snapshot.pricing) as FrozenPricing;
  const policy =
    provider.provider === 'litellm' ? undefined : structuredClone(directPricing(snapshot)!);
  let pending: Promise<StrictTransportResult> | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  async function drain(): Promise<void> {
    const current = pending;
    if (!current) return;
    try {
      await current;
    } catch {
      // The request failure is reported by callOnce; drain confirms local cleanup.
    } finally {
      if (pending === current) pending = undefined;
    }
  }
  return {
    callOnce(params: AgentCallParams): Promise<StrictTransportResult> {
      if (closed) return Promise.reject(new Error('Strict transport closed'));
      if (pending) return Promise.reject(new Error('Strict transport already has an active call'));
      pending = send(provider, pricing, policy, apiKey, params);
      return pending;
    },
    drain,
    close(): Promise<void> {
      closed = true;
      closing ??= drain();
      return closing;
    },
  };
}
