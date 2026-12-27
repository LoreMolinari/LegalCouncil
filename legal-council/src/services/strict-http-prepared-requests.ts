import type { RunSnapshot } from '../types/run-store.js';
import type { AgentCallParams } from '../engine/providers/types.js';
import {
  boundStrictV2Pricing,
  estimateStrictV2ProxyPricing,
  type StrictV2BoundedPricingPolicy,
} from '../engine/strict-v2-pricing.js';
import {
  prepareStrictV2BoundedRequest,
  type StrictV2PreparedRequest,
  type StrictV2PreparedProxyRequest,
} from './strict-v2-request-bound.js';

export type PreparedRequest = StrictV2PreparedRequest | StrictV2PreparedProxyRequest;

export function preparedRequests(
  provider: RunSnapshot['provider'],
  policy: StrictV2BoundedPricingPolicy,
) {
  const issued = new WeakSet<object>();
  return {
    issue(
      params: Readonly<AgentCallParams>,
      inputBound: Readonly<{ tokensPerByte: number; framingTokens: number }>,
    ): Readonly<PreparedRequest> {
      const date = new Date().toISOString().slice(0, 10);
      const request =
        policy.provider === 'litellm'
          ? prepareStrictV2BoundedRequest(provider, policy, params, date, inputBound)
          : prepareStrictV2BoundedRequest(provider, policy, params, date, inputBound);
      issued.add(request);
      return request;
    },
    consume(request: Readonly<PreparedRequest>): Error | undefined {
      if (!request || !issued.delete(request))
        return new Error('Strict prepared request unavailable');
      // The window's rates are its maximum, so the request day's bound holds on any later day in it.
      const today = new Date().toISOString().slice(0, 10);
      if (
        request.date > today ||
        !preparedPricingAvailable(policy, request.date) ||
        !preparedPricingAvailable(policy, today)
      )
        return new Error('Strict prepared request pricing unavailable');
      return undefined;
    },
  };
}

function preparedPricingAvailable(policy: StrictV2BoundedPricingPolicy, date: string): boolean {
  return policy.provider === 'litellm'
    ? estimateStrictV2ProxyPricing(policy, date).ok
    : boundStrictV2Pricing(policy, date).ok;
}
