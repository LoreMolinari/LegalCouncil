import type { StrictTransportResult } from '../engine/strict-worker-contract.js';
import { ChatCompletionError } from '../engine/chat-stream.js';
import {
  estimateStrictV2Pricing,
  type StrictV2PricingPolicy,
} from '../engine/strict-v2-pricing.js';
import type { FrozenPricing } from './strict-http-settings.js';

export type PricingWindow = Readonly<{ validFrom: string; validThrough: string }>;

/**
 * A call in flight at midnight is still priced: the frozen rates are the maximum over the
 * whole window, so any day inside it bounds the call at the request day's price.
 */
function insideWindow(window: PricingWindow, day: string): boolean {
  return day >= window.validFrom && day <= window.validThrough;
}

function invalidResponse(message: string, reportedCost: number | undefined): never {
  throw new ChatCompletionError('strict provider', message, undefined, reportedCost);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function validDetails(value: unknown, limit: number): boolean {
  if (value === undefined || value === null) return true;
  const details = record(value);
  if (!details) return false;
  return Object.values(details).every(
    (count) => Number.isSafeInteger(count) && Number(count) >= 0 && Number(count) <= limit,
  );
}

function completedTextResponse(
  response: Record<string, unknown> | undefined,
  choices: unknown,
  choice: Record<string, unknown> | undefined,
  message: Record<string, unknown> | undefined,
): boolean {
  return (
    Array.isArray(choices) &&
    choices.length === 1 &&
    choice?.finish_reason === 'stop' &&
    message?.role === 'assistant' &&
    (message.refusal === undefined || message.refusal === null) &&
    (message.tool_calls === undefined || message.tool_calls === null) &&
    (message.function_call === undefined || message.function_call === null) &&
    response?.error === undefined
  );
}

function usageCost(
  usage: Record<string, unknown> | undefined,
  pricing: FrozenPricing,
): number | undefined {
  const input = usage?.prompt_tokens;
  const output = usage?.completion_tokens;
  const total = usage?.total_tokens;
  if (
    !Number.isSafeInteger(input) ||
    Number(input) < 0 ||
    !Number.isSafeInteger(output) ||
    Number(output) < 0 ||
    !Number.isSafeInteger(Number(input) + Number(output)) ||
    (total !== undefined && total !== Number(input) + Number(output)) ||
    !validDetails(usage?.prompt_tokens_details, Number(input)) ||
    !validDetails(usage?.completion_tokens_details, Number(output))
  )
    return undefined;
  const cost =
    (Number(input) * pricing.inputUsdPerMillion + Number(output) * pricing.outputUsdPerMillion) /
    1e6;
  return Number.isFinite(cost) ? cost : undefined;
}

function policyCost(
  policy: StrictV2PricingPolicy,
  input: number,
  output: number,
  date: string,
  reportedCost: number | undefined,
  preparedBound?: Readonly<{ inputTokenUpperBound: number; costUpperBoundUsd: number | null }>,
): number {
  const estimate = estimateStrictV2Pricing(policy, {
    inputTokens: input,
    outputTokens: output,
    date,
  });
  if (!estimate.ok)
    return invalidResponse('Provider usage is outside the frozen pricing policy', reportedCost);
  const cost = Math.max(estimate.value.costUsd, reportedCost ?? 0);
  if (preparedBound?.costUpperBoundUsd != null && cost > preparedBound.costUpperBoundUsd)
    return invalidResponse('Provider cost exceeded the prepared bound', reportedCost);
  return cost;
}

export function parseStrictHttpResult(
  body: string,
  pricing: FrozenPricing,
  reportedCost: number | undefined,
  maxOutputTokens: number,
  policy: StrictV2PricingPolicy | undefined,
  date: string,
  preparedBound?: Readonly<{ inputTokenUpperBound: number; costUpperBoundUsd: number | null }>,
  proxyWindow?: PricingWindow,
): StrictTransportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return invalidResponse('Invalid provider response', reportedCost);
  }
  const response = record(parsed);
  const choices = response?.choices;
  const choice = Array.isArray(choices) ? record(choices[0]) : undefined;
  const message = record(choice?.message);
  const usage = record(response?.usage);
  const content = message?.content;
  const input = usage?.prompt_tokens;
  const output = usage?.completion_tokens;
  const estimatedCost = usageCost(usage, pricing);
  if (policy && response?.model !== policy.model)
    return invalidResponse('Provider response model does not match frozen pricing', reportedCost);
  if (choice?.finish_reason === 'length')
    return invalidResponse('Provider response reached the output limit', reportedCost);
  if (!completedTextResponse(response, choices, choice, message))
    return invalidResponse('Provider response did not complete a text answer', reportedCost);
  if (typeof content !== 'string' || !content.trim() || estimatedCost === undefined)
    return invalidResponse('Incomplete provider response', reportedCost);
  if (Number(output) > maxOutputTokens)
    return invalidResponse('Provider usage exceeded the output limit', reportedCost);
  if (preparedBound && Number(input) > preparedBound.inputTokenUpperBound)
    return invalidResponse('Provider usage exceeded the prepared input bound', reportedCost);
  const window = policy ?? proxyWindow;
  if (window && !insideWindow(window, new Date().toISOString().slice(0, 10)))
    return invalidResponse('Provider response is outside the frozen pricing window', reportedCost);
  const cost = policy
    ? policyCost(policy, Number(input), Number(output), date, reportedCost, preparedBound)
    : Math.max(estimatedCost, reportedCost ?? 0);
  return result(content, Number(input), Number(output), cost, window !== undefined);
}

function result(
  content: string,
  input: number,
  output: number,
  costUsd: number,
  costComplete: boolean,
): StrictTransportResult {
  return {
    content,
    isAiGenerated: true,
    tokens: {
      input,
      output,
      total: input + output,
      source: 'provider',
    },
    costUsd,
    costComplete,
  };
}
