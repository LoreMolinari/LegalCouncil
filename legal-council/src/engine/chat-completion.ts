// Re-export so existing imports from chat-completion.js still resolve.
export { ChatCompletionError } from './chat-stream.js';

// ─── Chat Completion Client ──────────────────────────────────────────────────
// The single adapter for the OpenAI chat-completions wire format. Two callers
// use it: the run path (OpenAICompatibleAgentProvider, any endpoint) and AI
// extraction (the configured provider endpoint). Everything that touches the
// request body, the error excerpt, the empty-completion check or the cost
// header lives here, so the two callers cannot drift apart.
//
// Interface: complete(system, user). Depth: one method hides the HTTP, the
// timeout, the streaming, the header-based cost and the token accounting.

import { calculateCallCost } from './providers/cost.js';
import { normalizeUsage, presentUsage, type UsageBlock } from './chat-usage.js';
import {
  readBoundedText,
  readCompletionJson,
  readStreamBody,
  ChatCompletionError,
} from './chat-stream.js';
import { FailedCallCost } from './chat-failed-cost.js';
import { MAX_REPORTED_COST_USD } from './reported-cost.js';
import { redactSecrets } from '../core/redact.js';

// ─── Constants ───────────────────────────────────────────────────────────────

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const ERROR_EXCERPT_CHARS = 300;
/** The most bytes of an error body read to build its excerpt. */
const MAX_ERROR_BODY_BYTES = 64 * 1024;
/** Default retries per call, applied to network errors, 429 and 5xx before any body is read. */
const DEFAULT_MAX_RETRIES = 3;
/** Default base of the exponential backoff (doubled, with full jitter, each retry). */
const DEFAULT_BASE_DELAY_MS = 500;
/** Upper bound on a single backoff sleep, so retry backoff cannot silently exceed the run heartbeat staleness window. */
const MAX_BACKOFF_DELAY_MS = 60_000;

/** What a provider call tells its host while it waits to retry. */
export interface BackoffInfo {
  /** Zero-based index of the failed attempt that is about to be retried. */
  attempt: number;
  /** How long the request will sleep before the next attempt, in milliseconds. */
  delayMs: number;
  /** Why the attempt is being retried, e.g. "HTTP 429" or "network error". */
  reason: string;
}

// ─── Types ───────────────────────────────────────────────────────────────────

export interface ChatCompletionOptions {
  /**
   * Names the endpoint in error messages, e.g. "litellm" or "AI extraction". The run path
   * also uses it as the provider label in transcripts and cost events.
   */
  label: string;
  /** Endpoint root, e.g. "http://127.0.0.1:4000" or "https://api.openai.com/v1". "/chat/completions" is appended. */
  baseUrl: string;
  model: string;
  /** Sent as a bearer token only when set. A LiteLLM proxy without a master key needs none. */
  apiKey?: string;
  /** Output limit. Omitted from the request when unset. */
  maxTokens?: number;
  /** Request field for the output limit. Defaults to max_tokens. */
  maxTokensField?: 'max_tokens' | 'max_completion_tokens';
  /** Omitted when unset, so models that only accept their default temperature still work. */
  temperature?: number;
  /** Request timeout. Defaults to ten minutes. */
  timeoutMs?: number;
  /**
   * Streams the response and reassembles the content from the server-sent events.
   * Some proxies cut a non-streaming request that stays silent for a few minutes
   * (observed as an empty HTTP 502 at about four minutes); a stream keeps bytes
   * moving, so the same generation completes.
   */
  stream?: boolean;
  /**
   * Asks for the token usage inside the stream (stream_options.include_usage).
   * Required by OpenAI; opt-in because partially compatible endpoints may reject it.
   */
  streamUsage?: boolean;
  /** Replaces the global fetch, e.g. in tests. */
  fetchImpl?: typeof fetch;
  /** Asks the endpoint for a JSON object (response_format json_object). */
  jsonMode?: boolean;
  /**
   * Endpoint-specific fields merged into the request body last. Kept as data so a
   * provider quirk (for example a proxy's thinking-mode switch) needs no client code.
   */
  extraBody?: Record<string, unknown>;
  /** Retryable 429/5xx and network errors before a response; body/stream failures are never retried.
   * Defaults to 3; ignored when singleAttempt is true. */
  maxRetries?: number;
  /**
   * At most one fetch per completion; reject redirects even if maxRetries is set.
   * A custom fetchImpl must honor redirect: 'error' and not retry independently.
   * Not exactly-once: an errored request may have arrived, and proxies/providers may retry.
   * Defaults to false.
   */
  singleAttempt?: boolean;
  /** Reject redirects instead of sending the request to another endpoint. */
  rejectRedirects?: boolean;
  /**
   * Base of the exponential backoff between retries. Each retry waits a random
   * fraction of `baseDelayMs * 2^(attempt)` (full jitter); a `Retry-After` response
   * header, when present, overrides the delay. Defaults to 500ms.
   */
  baseDelayMs?: number;
  /**
   * Invoked immediately before the client sleeps to retry. A host can use this to keep
   * a running sub-run's heartbeat alive while it is inside backoff, so an orphaned-run
   * sweep cannot mistake a retrying call for a dead run.
   */
  onBackoff?: (info: BackoffInfo) => void;
}

export interface ChatCompletionResult {
  content: string;
  /**
   * Token counts as the endpoint reported them. Absent when the response had no
   * usage block; `total` is the endpoint's total_tokens, or input + output.
   */
  usage?: {
    input: number;
    output: number;
    total: number;
    source: 'provider' | 'estimate';
    cachedInputTokens?: number;
  };
  /**
   * Cost of the call in USD. The x-litellm-response-cost header wins when the
   * endpoint reports one; otherwise the price table prices the call. Models
   * missing from the table get the table's most expensive price.
   */
  costUsd: number;
}

interface CompletionBody {
  choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>;
  usage?: UsageBlock;
}

/**
 * Milliseconds to honor for a `Retry-After` header: integer seconds, or an HTTP-date.
 * Returns undefined when the header is absent or unparsable (caller falls back to backoff).
 */
function parseRetryAfter(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.max(0, parsed - Date.now());
}

// ─── Client ──────────────────────────────────────────────────────────────────

export class ChatCompletionClient {
  private readonly url: string;

  constructor(private readonly options: ChatCompletionOptions) {
    this.url = `${options.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  }

  async complete(system: string, user: string): Promise<ChatCompletionResult> {
    const known = new FailedCallCost();
    try {
      return await this.completeTracked(system, user, known);
    } catch (error) {
      return known.rethrow(error, this.options.label);
    }
  }

  private async completeTracked(
    system: string,
    user: string,
    known: FailedCallCost,
  ): Promise<ChatCompletionResult> {
    const { options } = this;
    const doFetch = options.fetchImpl ?? fetch;
    const maxRetries = options.singleAttempt ? 0 : (options.maxRetries ?? DEFAULT_MAX_RETRIES);
    const pricingDate = new Date().toISOString().slice(0, 10);

    // Retry loop: only retries before any response body is consumed (network
    // errors, 429/5xx). Once body consumption starts (readBody/readStream) there
    // is never a retry — no duplicated deltas or double billing. Failed attempts
    // that report a cost are folded into the result so budget accounting does not
    // drift low.
    for (let attempt = 0; ; attempt++) {
      const last = attempt === maxRetries;
      let response: Response;
      try {
        response = await doFetch(this.url, this.buildRequest(system, user));
      } catch (err) {
        if (!last) {
          await this.backoff(attempt, undefined, 'network error');
          continue;
        }
        const detail = redactSecrets(err instanceof Error ? err.message : String(err));
        throw new ChatCompletionError(options.label, `${options.label} request failed: ${detail}`);
      }
      const retryable = response.status === 429 || response.status >= 500;
      if (!response.ok) {
        known.observe(response.headers);
        if (!last && retryable) {
          await this.backoff(
            attempt,
            response.headers.get('retry-after') ?? undefined,
            `HTTP ${response.status}`,
          );
          continue;
        }
        const read = await readBoundedText(response, MAX_ERROR_BODY_BYTES).catch(() => undefined);
        const detail = redactSecrets(read?.text ?? '')
          .replace(/\s+/g, ' ')
          .slice(0, ERROR_EXCERPT_CHARS);
        throw new ChatCompletionError(
          options.label,
          `${options.label} returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
          response.status,
        );
      }
      const failedCostUsd = known.known ?? 0;
      // If consuming the successful HTTP response fails, its header is a lower bound too.
      known.observe(response.headers);
      const result = options.stream
        ? await this.readStream(response, system, user, pricingDate)
        : await this.readBody(response, system, user, pricingDate);
      return failedCostUsd > 0 ? { ...result, costUsd: result.costUsd + failedCostUsd } : result;
    }
  }

  /** Build the POST request: headers + JSON body with model, messages and options. */
  private buildRequest(system: string, user: string): RequestInit {
    const { options } = this;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
    return {
      method: 'POST',
      ...(options.singleAttempt || options.rejectRedirects ? { redirect: 'error' as const } : {}),
      headers,
      body: JSON.stringify({
        model: options.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: options.temperature,
        [options.maxTokensField ?? 'max_tokens']: options.maxTokens,
        ...(options.jsonMode ? { response_format: { type: 'json_object' } } : {}),
        ...(options.stream ? { stream: true } : {}),
        ...(options.stream && options.streamUsage
          ? { stream_options: { include_usage: true } }
          : {}),
        ...(options.extraBody ?? {}),
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    };
  }

  /** Wait before a retry: exact `Retry-After` when present, otherwise full-jitter exponential backoff. */
  private async backoff(
    attempt: number,
    retryAfter: string | undefined,
    reason: string,
  ): Promise<void> {
    const { options } = this;
    const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    const exponent = Math.min(attempt, 30);
    const retryAfterMs = parseRetryAfter(retryAfter);
    // Full jitter: a random point in [0, cap]. `Retry-After` wins when present, bounded by MAX_BACKOFF_DELAY_MS.
    const delayMs =
      retryAfterMs !== undefined
        ? Math.min(retryAfterMs, MAX_BACKOFF_DELAY_MS)
        : Math.min(baseDelayMs * 2 ** exponent, MAX_BACKOFF_DELAY_MS) * Math.random();
    options.onBackoff?.({ attempt, delayMs, reason });
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  /** Non-streamed path: one JSON body carrying the message and the usage. */
  private async readBody(
    response: Response,
    system: string,
    user: string,
    pricingDate: string,
  ): Promise<ChatCompletionResult> {
    const body = (await readCompletionJson(response, this.options.label)) as CompletionBody;
    const choice = body.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== 'string' || content.trim() === '') {
      throw this.emptyCompletion(
        choice?.finish_reason,
        body.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
      );
    }
    if (choice?.finish_reason === 'length') throw this.truncatedCompletion();
    return this.result(content, body.usage, response.headers, system, user, pricingDate);
  }

  /**
   * Streamed path: delegates to the SSE stream reader, then normalises the
   * content/usage into a ChatCompletionResult. A stream that ends early is a
   * failed call — a truncated act is never recorded as a transcript.
   */
  private async readStream(
    response: Response,
    system: string,
    user: string,
    pricingDate: string,
  ): Promise<ChatCompletionResult> {
    const streamed = await readStreamBody(response, this.options.label);
    if (streamed.content.trim() === '') {
      throw this.emptyCompletion(
        streamed.finishReason,
        streamed.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
      );
    }
    if (streamed.finishReason === 'length') throw this.truncatedCompletion();
    return this.result(
      streamed.content,
      streamed.usage,
      response.headers,
      system,
      user,
      pricingDate,
    );
  }

  /**
   * The shared result: token counts and the cost (the x-litellm-response-cost header
   * wins when present, the price table otherwise).
   */
  private result(
    content: string,
    usage: UsageBlock | undefined,
    headers: Headers,
    system: string,
    user: string,
    pricingDate: string,
  ): ChatCompletionResult {
    const normalized = normalizeUsage(usage, content, system, user, this.options);

    const cost = calculateCallCost({ modelId: this.options.model, usage: normalized, pricingDate });
    const header = headers.get('x-litellm-response-cost');
    const reported = header !== null && header.trim() !== '' ? Number(header) : NaN;
    const hasReported = Number.isFinite(reported) && reported >= 0;
    return {
      content,
      usage: presentUsage(normalized, usage?.total_tokens),
      costUsd: hasReported ? Math.min(reported, MAX_REPORTED_COST_USD) : cost.totalCost,
    };
  }

  private truncatedCompletion(): ChatCompletionError {
    const { label, model } = this.options;
    return new ChatCompletionError(
      label,
      `${label} returned a truncated completion for model ${model}: the model hit the output limit. Raise the output limit for this model.`,
    );
  }

  /**
   * The failure for a response without usable text. When the endpoint says why (the
   * output limit, reasoning tokens), the message names the cause and the treatment,
   * so a dead run reads as an instruction instead of a mystery.
   */
  private emptyCompletion(finishReason?: string | null, reasoningTokens = 0): ChatCompletionError {
    const { label, model } = this.options;
    if (finishReason === 'length' && reasoningTokens > 0) {
      return new ChatCompletionError(
        label,
        `${label} returned an empty completion for model ${model}: the model spent ${reasoningTokens} output tokens on hidden reasoning and produced no text. Raise the output limit or disable thinking for this model.`,
      );
    }
    if (finishReason === 'length') {
      return new ChatCompletionError(
        label,
        `${label} returned an empty completion for model ${model}: the model hit the output limit and produced no text. Raise the output limit for this model.`,
      );
    }
    return new ChatCompletionError(
      label,
      `${label} returned an empty completion for model ${model}`,
    );
  }
}
