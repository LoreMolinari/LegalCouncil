import { createEstimatedUsage, estimateTextTokens } from './providers/cost.js';
import { findModelEntry } from './providers/models.js';
import type { TokenUsage } from './providers/types.js';
import { ChatCompletionError } from './chat-stream.js';
import type { ChatCompletionOptions } from './chat-completion.js';

/** Token counts as an endpoint reports them. */
export interface UsageBlock {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  /** vLLM-style split of the completion; reasoning tokens are billed as output. */
  completion_tokens_details?: { reasoning_tokens?: number; text_tokens?: number };
}

export function normalizeUsage(
  usage: UsageBlock | undefined,
  content: string,
  system: string,
  user: string,
  options: ChatCompletionOptions,
): TokenUsage {
  if (!usage) {
    const multiplier = findModelEntry(options.model)?.tokenEstimate?.inputTextMultiplier ?? 1;
    return createEstimatedUsage(
      estimateTextTokens(`${system}\n${user}`),
      0,
      options.maxTokens ?? estimateTextTokens(content),
      multiplier,
    );
  }
  const input = usage.prompt_tokens;
  const output = usage.completion_tokens;
  const cached = usage.prompt_tokens_details?.cached_tokens;
  if (
    !Number.isSafeInteger(input) ||
    input! < 0 ||
    !Number.isSafeInteger(output) ||
    output! < 0 ||
    (cached !== undefined && (!Number.isSafeInteger(cached) || cached < 0 || cached > input!)) ||
    (usage.total_tokens !== undefined &&
      (!Number.isSafeInteger(usage.total_tokens) || usage.total_tokens < 0))
  ) {
    throw new ChatCompletionError(options.label, 'Provider returned malformed token usage');
  }
  return {
    inputTokens: input!,
    outputTokens: output!,
    ...(cached === undefined ? {} : { cachedInputTokens: cached }),
    source: 'provider',
  };
}

export function presentUsage(usage: TokenUsage, providerTotal?: number) {
  return {
    input: usage.inputTokens,
    output: usage.outputTokens,
    total: providerTotal ?? usage.inputTokens + usage.outputTokens,
    source: usage.source,
    ...(usage.cachedInputTokens === undefined
      ? {}
      : { cachedInputTokens: usage.cachedInputTokens }),
  };
}
